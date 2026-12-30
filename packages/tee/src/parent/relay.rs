//! Resolve once per stream. Never pass a hostname to connect().
use crate::wire::*;
use anyhow::{Result, bail, ensure};
use std::net::{IpAddr, SocketAddr};
use tokio::{
    io::{AsyncWriteExt, copy_bidirectional},
    net::{TcpStream, lookup_host},
    time::timeout,
};
use tokio_vsock::VsockStream;

fn public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(a) => !matches!(
            a.octets(),
            [0 | 10 | 127 | 224..=255, ..]
                | [100, 64..=127, ..]
                | [169, 254, ..]
                | [172, 16..=31, ..]
                | [192, 0, 0 | 2, ..]
                | [192, 31, 196, ..]
                | [192, 52, 193, ..]
                | [192, 88, 99, ..]
                | [192, 168, ..]
                | [192, 175, 48, ..]
                | [198, 18 | 19, ..]
                | [198, 51, 100, ..]
                | [203, 0, 113, ..]
        ),
        // Only global unicast. Exclude protocol assignments, documentation,
        // 6to4, AS112 and former 6bone space. This also excludes mapped addresses.
        IpAddr::V6(a) => {
            matches!(a.segments()[0], 0x2000..=0x3fff)
                && !matches!(
                    a.segments(),
                    [0x2001, 0..=0x1ff | 0xdb8, ..]
                        | [0x2002 | 0x3ffe, ..]
                        | [0x2620, 0x4f, 0x8000, ..]
                        | [0x3fff, 0..=0xfff, ..]
                )
        }
    }
}

fn validate(answers: &[SocketAddr]) -> Result<()> {
    ensure!(!answers.is_empty() && answers.iter().all(|a| a.port() == 443 && public(a.ip())));
    Ok(())
}

async fn dial(stream: &mut VsockStream) -> Result<TcpStream> {
    let bytes = read_frame(stream, 512).await?;
    let Destination { host, port } = serde_json::from_slice(&bytes)?;
    ensure!(port == 443 && host.len() <= 253 && host.contains('.'));
    ensure!(host.split('.').all(|l| {
        (1..=63).contains(&l.len())
            && !l.starts_with('-')
            && !l.ends_with('-')
            && l.bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    }));
    ensure!(
        host.rsplit('.')
            .next()
            .unwrap()
            .bytes()
            .any(|b| b.is_ascii_lowercase())
    );
    // A trailing dot stops the resolver from appending a local search suffix.
    let answers: Vec<_> = lookup_host((format!("{host}.").as_str(), port))
        .await?
        .collect();
    validate(&answers)?;
    for addr in answers {
        if let Ok(Ok(socket)) =
            timeout(std::time::Duration::from_secs(3), TcpStream::connect(addr)).await
        {
            ensure!(socket.peer_addr()? == addr);
            return Ok(socket);
        }
    }
    bail!("origin unavailable")
}

pub(super) async fn forward(mut stream: VsockStream) -> Result<()> {
    let Ok(mut socket) = dial(&mut stream).await else {
        stream.write_u8(1).await?;
        return Ok(());
    };
    stream.write_u8(0).await?;
    copy_bidirectional(&mut stream, &mut socket).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reject_mixed_answers_and_non_global_destinations() {
        let good = "1.1.1.1:443".parse().unwrap();
        assert!(validate(&[good, "[2606:4700:4700::1111]:443".parse().unwrap()]).is_ok());
        for s in [
            "127.0.0.1",
            "10.0.0.1",
            "100.64.0.1",
            "169.254.169.254",
            "0.1.2.3",
            "240.1.2.3",
            "198.18.0.1",
            "192.0.2.1",
            "172.31.0.1",
            "224.0.0.1",
            "192.168.0.2",
            "::",
            "::1",
            "::ffff:127.0.0.1",
            "::ffff:1.1.1.1",
            "64:ff9b::1",
            "fd00:ec2::254",
            "fe80::1",
            "ff02::1",
            "2001:db8::1",
            "2002:7f00:1::",
            "3fff::1",
        ] {
            assert!(
                validate(&[good, SocketAddr::new(s.parse().unwrap(), 443)]).is_err(),
                "{s}"
            );
        }
        assert!(validate(&[]).is_err());
        assert!(validate(&["1.1.1.1:80".parse().unwrap()]).is_err());
    }
}
