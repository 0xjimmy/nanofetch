use super::{Evidence, TeeProvider};
use crate::wire::MAX_SAFE;
use anyhow::{Context, Result, bail, ensure};
use aws_lc_rs::signature::{ECDSA_P384_SHA384_ASN1, ECDSA_P384_SHA384_FIXED, UnparsedPublicKey};
use aws_nitro_enclaves_nsm_api::{
    api::{Digest as Bank, Request, Response},
    driver::{nsm_exit, nsm_init, nsm_process_request},
};
use minicbor::{Decoder, Encoder, data::Type};
use sha2::{Digest, Sha256};
use x509_cert::{
    Certificate, Version,
    der::{Decode, Encode, asn1::ObjectIdentifier as Oid},
    ext::pkix::{BasicConstraints, KeyUsage},
};
use zeroize::Zeroizing;

// SHA-256 of AWS Nitro Enclaves Root-G1 DER, also pinned by protocol/cose.go.
const ROOT: &str = "641a0321a3e244efe456463195d606317ed7cdcc3c1756e09893f3c68f79bb5b";
struct Device(i32);
impl Drop for Device {
    fn drop(&mut self) {
        nsm_exit(self.0)
    }
}
pub struct Nitro {
    device: Device,
    identity: Identity,
}
struct Identity {
    module: String,
    pcr: [[u8; 48]; 3],
    root: [u8; 32],
}

impl Nitro {
    pub fn open() -> Result<Self> {
        let fd = nsm_init();
        ensure!(fd >= 0, "NSM unavailable");
        let device = Device(fd);
        let Response::DescribeNSM {
            module_id: module,
            digest: Bank::SHA384,
            ..
        } = nsm_process_request(fd, Request::DescribeNSM)
        else {
            bail!("invalid NSM")
        };
        ensure!(!module.is_empty());
        let mut pcr = [[0u8; 48]; 3];
        for (i, digest) in pcr.iter_mut().enumerate() {
            let Response::DescribePCR { lock: true, data } =
                nsm_process_request(fd, Request::DescribePCR { index: i as u16 })
            else {
                bail!("PCR unavailable")
            };
            *digest = data.as_slice().try_into()?;
            ensure!(*digest != [0; 48], "unmeasured enclave");
        }
        let mut root = [0u8; 32];
        hex::decode_to_slice(ROOT, &mut root)?;
        Ok(Self {
            device,
            identity: Identity { module, pcr, root },
        })
    }
}

impl TeeProvider for Nitro {
    fn random(&self) -> Result<Zeroizing<Vec<u8>>> {
        let Response::GetRandom { random } = nsm_process_request(self.device.0, Request::GetRandom)
        else {
            bail!("NSM entropy unavailable")
        };
        let buf = Zeroizing::new(random);
        ensure!(buf.len() >= 32);
        Ok(buf)
    }
    fn read(&self, data: Option<&[u8; 32]>) -> Result<Evidence> {
        let random = self.random()?;
        let nonce = &random[..32];
        let request = Request::Attestation {
            nonce: Some(nonce.to_vec().into()),
            user_data: data.map(|d| d.to_vec().into()),
            public_key: None,
        };
        let Response::Attestation { document } = nsm_process_request(self.device.0, request) else {
            bail!("NSM unavailable")
        };
        let timestamp = self.identity.verify(&document, nonce, data)?;
        Ok(Evidence {
            timestamp,
            document,
        })
    }
    fn deployment(&self, release: &[u8; 32], ca: &[u8; 32]) -> [u8; 32] {
        self.identity.deployment(release, ca)
    }
}

impl Identity {
    fn deployment(&self, release: &[u8; 32], ca: &[u8; 32]) -> [u8; 32] {
        let mut state = Sha256::new()
            .chain_update(b"nanofetch:deployment:v1")
            .chain_update(release)
            .chain_update(1u16.to_be_bytes())
            .chain_update(self.root);
        for p in self.pcr {
            state.update(p)
        }
        state.chain_update(ca).finalize().into()
    }
    fn verify(&self, doc: &[u8], nonce: &[u8], data: Option<&[u8; 32]>) -> Result<u64> {
        ensure!(doc.len() <= 16384 && nonce.len() == 32);
        let mut outer = Decoder::new(doc);
        if outer.datatype()? == Type::Tag {
            ensure!(outer.tag()?.as_u64() == 18)
        }
        ensure!(outer.array()? == Some(4));
        let protected = outer.bytes()?;
        ensure!(protected == [0xa1, 1, 0x38, 0x22] && outer.map()? == Some(0));
        let payload = outer.bytes()?;
        let signature = outer.bytes()?;
        ensure!(signature.len() == 96 && outer.position() == doc.len());
        let mut signed = Encoder::new(Vec::new());
        signed
            .array(4)?
            .str("Signature1")?
            .bytes(protected)?
            .bytes(&[])?
            .bytes(payload)?;
        let signed = signed.into_writer();
        ensure!(signed.len() <= 4591);

        // Parse the fixed structure directly. No recursive generic CBOR tree
        // or map conversions that could discard duplicate fields.
        let mut d = Decoder::new(payload);
        let count = d.map()?;
        ensure!(count.is_none() || count == Some(9));
        let mut fields = std::collections::BTreeSet::new();
        let mut chain: [&[u8]; 5] = [&[]; 5];
        let mut timestamp = 0;
        for _ in 0..9 {
            let name = d.str()?;
            ensure!(fields.insert(name));
            match name {
                "module_id" => ensure!(d.str()? == self.module),
                "digest" => ensure!(d.str()? == "SHA384"),
                "timestamp" => {
                    timestamp = d.u64()?;
                    ensure!((1..=MAX_SAFE).contains(&timestamp))
                }
                "pcrs" => self.measurements(&mut d)?,
                "certificate" => chain[4] = d.bytes()?,
                "cabundle" => {
                    ensure!(d.array()? == Some(4));
                    for cert in &mut chain[..4] {
                        *cert = d.bytes()?
                    }
                }
                "nonce" => ensure!(d.bytes()? == nonce),
                "user_data" => match data {
                    Some(v) => ensure!(d.bytes()? == v),
                    None => d.null()?,
                },
                "public_key" => d.null()?,
                _ => bail!("unknown attestation field"),
            }
        }
        if count.is_none() {
            end_indefinite(&mut d)?
        }
        ensure!(d.position() == payload.len());
        ensure!(Sha256::digest(chain[0])[..] == self.root);
        let leaf = verify_chain(&chain, timestamp)?;
        UnparsedPublicKey::new(&ECDSA_P384_SHA384_FIXED, leaf)
            .verify(&signed, signature)
            .map_err(|_| anyhow::anyhow!("invalid document signature"))?;
        Ok(timestamp)
    }

    fn measurements(&self, d: &mut Decoder<'_>) -> Result<()> {
        let n = d.map()?;
        ensure!(n.is_none_or(|n| (3..=32).contains(&n)));
        let mut seen = 0u32;
        for _ in 0..n.unwrap_or(32) {
            if n.is_none() && d.datatype()? == Type::Break {
                break;
            }
            let index = d.u8()?;
            ensure!(index < 32 && seen & (1 << index) == 0);
            seen |= 1 << index;
            let hash = d.bytes()?;
            ensure!(hash.len() == 48);
            if index < 3 {
                ensure!(hash == self.pcr[index as usize] && hash != [0; 48])
            }
        }
        if n.is_none() {
            end_indefinite(d)?
        }
        ensure!(seen & 7 == 7);
        Ok(())
    }
}

fn end_indefinite(d: &mut Decoder<'_>) -> Result<()> {
    ensure!(d.datatype()? == Type::Break);
    d.set_position(d.position() + 1);
    Ok(())
}

// Verify the exact ordered chain. The caller checks the pinned root digest.
// Use the signed issuance time, including milliseconds, for every certificate.
fn verify_chain(chain: &[&[u8]; 5], timestamp: u64) -> Result<Vec<u8>> {
    let mut issuer = None;
    let mut key = Vec::new();
    for (level, der) in chain.iter().enumerate() {
        ensure!(der.len() <= 1024);
        let cert = Certificate::from_der(der)?;
        ensure!(cert.to_der()? == *der);
        let t = &cert.tbs_certificate;
        let body = t.to_der()?;
        ensure!(body.len() <= 896 && t.version == Version::V3);
        ensure!(
            t.signature == cert.signature_algorithm
                && t.signature.oid == Oid::new_unwrap("1.2.840.10045.4.3.3")
                && t.signature.parameters.is_none()
        );
        let at = std::time::Duration::from_millis(timestamp);
        ensure!(
            t.validity.not_before.to_unix_duration() <= at
                && at <= t.validity.not_after.to_unix_duration()
        );
        ensure!(&t.issuer == issuer.as_ref().unwrap_or(&t.subject));
        let mut seen = std::collections::BTreeSet::new();
        for ext in t.extensions.as_deref().unwrap_or_default() {
            ensure!(seen.insert(ext.extn_id));
            if ext.critical {
                ensure!(
                    ext.extn_id == Oid::new_unwrap("2.5.29.19")
                        || ext.extn_id == Oid::new_unwrap("2.5.29.15")
                )
            }
        }
        let (critical, basic) = t
            .get::<BasicConstraints>()?
            .context("missing constraints")?;
        let (_, usage) = t.get::<KeyUsage>()?.context("missing usage")?;
        let ca = level < 4;
        ensure!(critical && basic.ca == ca && usage.key_cert_sign() == ca);
        if ca {
            ensure!(
                basic
                    .path_len_constraint
                    .is_none_or(|n| n as usize >= 3 - level)
            )
        } else {
            ensure!(basic.path_len_constraint.is_none() && usage.digital_signature())
        }
        let pk = &t.subject_public_key_info;
        ensure!(
            pk.algorithm.oid == Oid::new_unwrap("1.2.840.10045.2.1")
                && pk
                    .algorithm
                    .parameters
                    .as_ref()
                    .context("missing curve")?
                    .decode_as::<Oid>()?
                    == Oid::new_unwrap("1.3.132.0.34")
        );
        let bytes = pk
            .subject_public_key
            .as_bytes()
            .context("invalid public key")?;
        ensure!(bytes.len() == 97 && bytes[0] == 4);
        let parent = if level == 0 { bytes } else { &key };
        UnparsedPublicKey::new(&ECDSA_P384_SHA384_ASN1, parent)
            .verify(
                &body,
                cert.signature.as_bytes().context("invalid signature")?,
            )
            .map_err(|_| anyhow::anyhow!("invalid certificate signature"))?;
        key = bytes.to_vec();
        issuer = Some(t.subject.clone());
    }
    Ok(key)
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{Engine, engine::general_purpose::STANDARD};

    #[test]
    fn verify_historical_nsm_document_and_reject_substitutions() {
        // Consume the original Nitro bytes only, never a beta proof.
        let json: serde_json::Value =
            serde_json::from_slice(include_bytes!("../../verify/testdata/nitro-v2.json")).unwrap();
        let mut doc = STANDARD
            .decode(json["attestationDoc"].as_str().unwrap())
            .unwrap();
        let mut d = Decoder::new(&doc);
        d.array().unwrap();
        d.bytes().unwrap();
        d.map().unwrap();
        let q = aws_nitro_enclaves_nsm_api::api::AttestationDoc::from_binary(d.bytes().unwrap())
            .unwrap();
        let mut id = Identity {
            module: q.module_id,
            pcr: std::array::from_fn(|i| q.pcrs[&i].as_slice().try_into().unwrap()),
            root: hex::decode(ROOT).unwrap().try_into().unwrap(),
        };
        let nonce = q.nonce.unwrap();
        let data = q.user_data.unwrap();
        let data = Some(data.as_slice().try_into().unwrap());
        assert_eq!(id.verify(&doc, &nonce, data).unwrap(), q.timestamp);
        assert!(id.verify(&doc, &[0; 32], data).is_err());
        assert!(id.verify(&doc, &nonce, None).is_err());
        assert!(id.verify(&doc, &nonce, Some(&[0; 32])).is_err());
        id.pcr[0][2] ^= 1;
        assert!(id.verify(&doc, &nonce, data).is_err());
        id.pcr[0][2] ^= 1;
        id.root[0] ^= 1;
        assert!(id.verify(&doc, &nonce, data).is_err());
        id.root[0] ^= 1;
        *doc.last_mut().unwrap() ^= 1;
        assert!(id.verify(&doc, &nonce, data).is_err());
        *doc.last_mut().unwrap() ^= 1;
        doc.push(0);
        assert!(id.verify(&doc, &nonce, data).is_err());
    }

    #[test]
    fn deployment_layout() {
        let id = Identity {
            module: String::new(),
            pcr: [[2; 48], [3; 48], [4; 48]],
            root: [1; 32],
        };
        assert_eq!(
            hex::encode(id.deployment(&[6; 32], &[5; 32])),
            "4333ef9a2b793716584c8c83792a68983fd791aab1973d5b3de64a8b1f09a880"
        );
    }
}
