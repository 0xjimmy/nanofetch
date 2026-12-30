use crate::wire::*;
use serde_json::Value;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

const LIMIT: usize = 16384;
const AUTH: Failure = Failure(401, "UNAUTHORIZED");

fn parse(head: &[u8], token: &[u8; 32]) -> Outcome<usize> {
    if head
        .split_inclusive(|b| *b == b'\n')
        .any(|line| !line.ends_with(b"\r\n"))
    {
        return Err(BAD);
    }
    let mut headers = [httparse::EMPTY_HEADER; 64];
    let mut req = httparse::Request::new(&mut headers);
    if req.parse(head) != Ok(httparse::Status::Complete(head.len())) || req.version != Some(1) {
        return Err(BAD);
    }
    let mut auth = false;
    let mut host = false;
    let mut size = None;
    let mut json = false;
    for h in req.headers {
        match h.name.to_ascii_lowercase().as_str() {
            "authorization" if !auth => {
                if !bool::from(Sha256::digest(h.value).as_slice().ct_eq(token)) {
                    return Err(AUTH);
                }
                auth = true
            }
            "host" if !host && !h.value.is_empty() => host = true,
            "content-length" if size.is_none() && h.value.iter().all(u8::is_ascii_digit) => {
                let n = std::str::from_utf8(h.value)
                    .map_err(|_| BAD)?
                    .parse::<usize>()
                    .map_err(|_| BAD)?;
                if n > MAX_COMMAND {
                    return Err(Failure(413, "REQUEST_TOO_LARGE"));
                }
                size = Some(n);
            }
            "content-type" if !json && h.value.eq_ignore_ascii_case(b"application/json") => {
                json = true
            }
            "authorization" | "host" | "content-length" | "content-type" | "content-encoding"
            | "transfer-encoding" | "expect" | "upgrade" | "trailer" => return Err(BAD),
            _ => (),
        }
    }
    if !auth {
        return Err(AUTH);
    }
    if !host {
        return Err(BAD);
    }
    match (req.method, req.path) {
        (Some("GET"), Some("/health")) if size.unwrap_or(0) == 0 => Ok(0),
        (Some("POST"), Some("/observe")) if json && size.unwrap_or(0) > 0 => Ok(size.unwrap()),
        _ => Err(BAD),
    }
}

pub(super) async fn read(
    stream: &mut (impl AsyncRead + Unpin),
    token: &[u8; 32],
) -> Outcome<Vec<u8>> {
    let mut head = vec![0; LIMIT];
    let mut used: usize = 0;
    loop {
        let from = used.saturating_sub(3);
        let n = stream.read(&mut head[used..]).await.map_err(|_| BAD)?;
        if n == 0 {
            return Err(BAD);
        }
        used += n;
        if let Some(i) = head[from..used].windows(4).position(|s| s == b"\r\n\r\n") {
            let end = from + i + 4;
            let len = parse(&head[..end], token)?;
            let got = used - end;
            if got > len {
                return Err(BAD);
            }
            let mut body = vec![0; len];
            body[..got].copy_from_slice(&head[end..used]);
            stream.read_exact(&mut body[got..]).await.map_err(|_| BAD)?;
            return Ok(body);
        }
    }
}

pub(super) async fn reply(
    stream: &mut (impl AsyncWrite + Unpin),
    result: Outcome<Value>,
) -> anyhow::Result<()> {
    let (status, body) = match result {
        Ok(body) => (200, body),
        Err(err) => (err.0, err.body()),
    };
    let buf = serde_json::to_vec(&body)?;
    let reason = if status == 200 { "OK" } else { "Error" };
    let header = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: {}\r\n\r\n",
        buf.len()
    );
    stream.write_all(header.as_bytes()).await?;
    stream.write_all(&buf).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn authenticated_routes_only() {
        let digest = Sha256::digest(b"Bearer test").into();
        let health = "GET /health HTTP/1.1\r\nHost: private\r\nAuthorization: Bearer test\r\n\r\n";
        assert!(
            read(&mut health.as_bytes(), &digest)
                .await
                .unwrap()
                .is_empty()
        );
        for s in [
            health.replace("test", "bad"),
            health.replace("/health", "/health?q"),
            health.replace(
                "Authorization:",
                "Authorization: Bearer test\r\nAuthorization:",
            ),
            health.replace("Host:", "Transfer-Encoding: chunked\r\nHost:"),
            health.replace("Host:", "Content-Length: 10000000\r\nHost:"),
            health.replace("\r\n", "\n"),
            format!("{health}x"),
        ] {
            assert!(read(&mut s.as_bytes(), &digest).await.is_err());
        }
    }
}
