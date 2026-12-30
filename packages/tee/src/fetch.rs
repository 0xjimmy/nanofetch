//! The relay sees a destination and TLS records. It never supplies roots,
//! a clock, a request buffer or plaintext to the evaluator.
use crate::{policy::Policy, wire::*};
use anyhow::{Context, Result, bail, ensure};
use rustls::{
    ClientConfig, RootCertStore,
    client::Resumption,
    crypto::aws_lc_rs::{default_provider, kx_group::X25519MLKEM768},
    pki_types::{CertificateDer, ServerName, UnixTime, pem::PemObject},
    time_provider::TimeProvider,
};
use sha2::{Digest, Sha256};
use std::{sync::Arc, time::Duration};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio_vsock::{VsockAddr, VsockStream};
use x509_cert::{Certificate, der::Decode};

#[derive(Debug)]
struct SignedTime(UnixTime);
impl TimeProvider for SignedTime {
    fn current_time(&self) -> Option<UnixTime> {
        Some(self.0)
    }
}
pub struct Roots {
    store: Arc<RootCertStore>,
    der: Vec<CertificateDer<'static>>,
}
pub struct Response {
    pub body: Vec<u8>,
    pub valid_until_ms: u64,
}

fn expiry(der: &CertificateDer<'_>, start: u64) -> Result<u64> {
    let validity = Certificate::from_der(der.as_ref())?
        .tbs_certificate
        .validity;
    let ms = Duration::from_millis(start);
    ensure!(
        validity.not_before.to_unix_duration() <= ms && ms <= validity.not_after.to_unix_duration()
    );
    Ok(validity
        .not_after
        .to_unix_duration()
        .as_millis()
        .try_into()?)
}

impl Roots {
    pub fn pinned(pem: &[u8], expected: &[u8; 32]) -> Result<Self> {
        ensure!(
            Sha256::digest(pem)[..] == *expected,
            "HTTPS bundle digest mismatch"
        );
        let mut store = RootCertStore::empty();
        let mut der = vec![];
        for item in CertificateDer::pem_slice_iter(pem) {
            let cert = item?;
            store.add(cert.clone())?;
            der.push(cert);
        }
        ensure!(!der.is_empty(), "empty HTTPS trust store");
        Ok(Self {
            store: Arc::new(store),
            der,
        })
    }

    pub async fn fetch(&self, p: &Policy, start: u64) -> Result<Response> {
        let mut proxy = VsockStream::connect(VsockAddr::new(3, RELAY_PORT)).await?;
        ensure!(proxy.peer_addr()?.cid() == 3);
        let dest = Destination {
            host: p.host(),
            port: 443,
        };
        write_frame(&mut proxy, &serde_json::to_vec(&dest)?).await?;
        ensure!(proxy.read_u8().await? == 0);
        let now = UnixTime::since_unix_epoch(Duration::from_millis(start));
        let mut provider = default_provider();
        if p.pq_hybrid_tls() {
            provider.kx_groups = vec![X25519MLKEM768]
        }
        let algs = provider.signature_verification_algorithms.all;
        let mut config =
            ClientConfig::builder_with_details(Arc::new(provider), Arc::new(SignedTime(now)))
                .with_protocol_versions(&[&rustls::version::TLS13])?
                .with_root_certificates(self.store.clone())
                .with_no_client_auth();
        config.resumption = Resumption::disabled();
        config.enable_early_data = false;
        config.alpn_protocols = vec![b"http/1.1".to_vec()];
        let name = ServerName::try_from(p.host().to_owned())?;
        let mut tls = tokio_rustls::TlsConnector::from(Arc::new(config))
            .connect(name, proxy)
            .await?;
        let (_, conn) = tls.get_ref();
        ensure!(conn.alpn_protocol().is_none_or(|v| v == b"http/1.1"));
        if p.pq_hybrid_tls() {
            ensure!(
                conn.negotiated_key_exchange_group()
                    .is_some_and(|g| g.name() == X25519MLKEM768.name())
            )
        }
        // Recover the exact validated path, including its trust anchor. An
        // alternate chain that becomes valid later must not extend coverage.
        let (leaf, intermediates) = conn
            .peer_certificates()
            .and_then(|v| v.split_first())
            .context("missing certificate")?;
        let end = webpki::EndEntityCert::try_from(leaf)?;
        let path = end.verify_for_usage(
            algs,
            &self.store.roots,
            intermediates,
            now,
            webpki::KeyUsage::server_auth(),
            None,
            None,
        )?;
        let index = self
            .store
            .roots
            .iter()
            .position(|a| std::ptr::eq(a, path.anchor()))
            .context("untrusted root")?;
        let mut valid_until_ms = expiry(leaf, start)?.min(expiry(&self.der[index], start)?);
        for cert in path.intermediate_certificates() {
            valid_until_ms = valid_until_ms.min(expiry(&cert.der(), start)?)
        }
        tls.write_all(p.request()).await?;
        tls.flush().await?;
        let body = response(tls, p.max_header_bytes(), p.max_body_bytes()).await?;
        Ok(Response {
            body,
            valid_until_ms,
        })
    }
}

async fn line(
    reader: &mut (impl AsyncBufRead + Unpin),
    budget: &mut usize,
    buf: &mut Vec<u8>,
) -> Result<()> {
    let begin = buf.len();
    let n = reader.take(*budget as u64).read_until(b'\n', buf).await?;
    ensure!(buf[begin..].ends_with(b"\r\n"));
    *budget -= n;
    Ok(())
}

enum Framing {
    Length(usize),
    Chunked,
}
fn framing(head: &[u8]) -> Result<Framing> {
    let mut fields = [httparse::EMPTY_HEADER; 128];
    let mut parsed = httparse::Response::new(&mut fields);
    ensure!(parsed.parse(head)? == httparse::Status::Complete(head.len()));
    ensure!(parsed.code == Some(200) && parsed.version == Some(1));
    let mut framing = None;
    let mut encoding = false;
    for field in parsed.headers {
        let v = field.value;
        match field.name.to_ascii_lowercase().as_str() {
            "content-length" => {
                ensure!(framing.is_none() && v.iter().all(u8::is_ascii_digit));
                framing = Some(Framing::Length(std::str::from_utf8(v)?.parse()?));
            }
            "transfer-encoding" => {
                ensure!(framing.is_none() && v.eq_ignore_ascii_case(b"chunked"));
                framing = Some(Framing::Chunked);
            }
            "content-encoding" => {
                ensure!(!encoding && v.eq_ignore_ascii_case(b"identity"));
                encoding = true
            }
            "trailer" | "upgrade" => bail!("unsupported framing"),
            _ => (),
        }
    }
    framing.context("missing body length")
}

async fn response(r: impl AsyncRead + Unpin, mut budget: usize, max: usize) -> Result<Vec<u8>> {
    let mut reader = BufReader::new(r);
    let mut buf = Vec::new();
    loop {
        line(&mut reader, &mut budget, &mut buf).await?;
        if buf.ends_with(b"\r\n\r\n") {
            break;
        }
    }
    let mut body = Vec::new();
    match framing(&buf)? {
        Framing::Length(n) => {
            ensure!(n <= max);
            body.resize(n, 0);
            reader.read_exact(&mut body).await?;
        }
        Framing::Chunked => loop {
            buf.clear();
            line(&mut reader, &mut budget, &mut buf).await?;
            let digits = &buf[..buf.len() - 2];
            ensure!(digits.iter().all(u8::is_ascii_hexdigit));
            let n = usize::from_str_radix(std::str::from_utf8(digits)?, 16)?;
            let start = body.len();
            ensure!(n <= max - start);
            body.resize(start + n, 0);
            reader.read_exact(&mut body[start..]).await?;
            buf.clear();
            line(&mut reader, &mut budget, &mut buf).await?;
            ensure!(buf == b"\r\n");
            if n == 0 {
                break;
            }
        },
    }
    ensure!(reader.fill_buf().await?.is_empty());
    Ok(body)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reject_changed_roots_and_out_of_interval_certificates() {
        use base64::{Engine, engine::general_purpose::STANDARD};
        let fixture: serde_json::Value =
            serde_json::from_slice(include_bytes!("../verify/testdata/nitro-v2.json")).unwrap();
        let doc = STANDARD
            .decode(fixture["attestationDoc"].as_str().unwrap())
            .unwrap();
        let mut d = minicbor::Decoder::new(&doc);
        d.array().unwrap();
        d.bytes().unwrap();
        d.map().unwrap();
        let evidence =
            aws_nitro_enclaves_nsm_api::api::AttestationDoc::from_binary(d.bytes().unwrap())
                .unwrap();
        let root = STANDARD.encode(&evidence.cabundle[0]);
        let pem = format!("-----BEGIN CERTIFICATE-----\n{root}\n-----END CERTIFICATE-----\n");
        let pin = Sha256::digest(pem.as_bytes()).into();
        assert!(Roots::pinned(pem.as_bytes(), &pin).is_ok());
        assert!(Roots::pinned(pem.trim_end().as_bytes(), &pin).is_err());
        let leaf = CertificateDer::from(evidence.certificate.as_slice());
        let end = expiry(&leaf, evidence.timestamp).unwrap();
        assert!(expiry(&leaf, 1).is_err());
        assert!(expiry(&leaf, end + 1).is_err());
    }

    #[tokio::test]
    async fn strict_lengths_and_chunk_framing() {
        let good = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\n\r\n";
        assert_eq!(
            response(good.as_bytes(), good.len() - 2, 2).await.unwrap(),
            b"{}"
        );
        assert!(response(good.as_bytes(), good.len() - 3, 2).await.is_err());
        assert!(response(good.as_bytes(), 200, 1).await.is_err());
        let length = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}";
        assert_eq!(response(length.as_bytes(), 100, 2).await.unwrap(), b"{}");
        for value in [
            length.replace("200", "301"),
            length.replace("1.1", "1.0"),
            length.replace("{}", "{"),
            length.replace("{}", "{}x"),
            length.replace("\r\n", "\n"),
            length.replace("2", "3"),
            length.replace("Content-Length", "Content-Encoding: gzip\r\nContent-Length"),
            length.replace("Content-Length", "Content-Length: 2\r\nContent-Length"),
            length.replace("Content-Length", "X: x\r\n folded\r\nContent-Length"),
            good.replace(
                "Transfer-Encoding",
                "Content-Length: 2\r\nTransfer-Encoding",
            ),
            good.replace("0\r\n", "0\r\nX: trailer\r\n"),
            good.replace("2\r\n", "2;ext\r\n"),
            good.replace("0\r\n\r\n", "0\r\n"),
            format!("{good}x"),
        ] {
            assert!(
                response(value.as_bytes(), 200, 100).await.is_err(),
                "{value}"
            );
        }
    }
}
