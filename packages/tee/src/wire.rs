//! A connection carries one command and one reply. The relay has a separate port.
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json, value::RawValue};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub const VERSION: u8 = 2;
pub const MAX_FRAME: usize = 2 << 20;
pub const MAX_COMMAND: usize = 65_536 + 1024;
pub const COMMAND_PORT: u32 = 5000;
pub const RELAY_PORT: u32 = 5001;
pub const MAX_SAFE: u64 = (1 << 53) - 1;
pub const DEADLINE: Duration = Duration::from_secs(35);
pub const CAPACITY: usize = 16;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Destination<'a> {
    pub host: &'a str,
    pub port: u16,
}

#[derive(Deserialize, PartialEq, Eq, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    Boot,
    Activate,
    Collect,
    Retire,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Command<'a> {
    pub command: Action,
    pub replica_id: &'a str,
    pub boot_generation: u64,
    pub session_generation: u64,
    #[serde(default, deserialize_with = "present")]
    pub ttl_seconds: Option<u32>,
    #[serde(default, deserialize_with = "present")]
    pub key_hash: Option<&'a str>,
    #[serde(default, deserialize_with = "present")]
    pub job_id: Option<&'a str>,
    #[serde(default, deserialize_with = "present")]
    pub attempt_generation: Option<u64>,
    #[serde(default, deserialize_with = "present")]
    pub policy_hash: Option<&'a str>,
    #[serde(default, deserialize_with = "present")]
    pub program_limits: Option<crate::limits::ProgramLimits>,
    #[serde(default, deserialize_with = "present", borrow)]
    pub policy: Option<&'a RawValue>,
}

// Missing fields are allowed only for other commands. Explicit null is never valid.
fn present<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

pub fn valid_replica(s: &str) -> bool {
    (1..=128).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
}

fn hex32(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
pub fn hash(s: &str) -> Result<[u8; 32]> {
    let mut digest = [0; 32];
    ensure!(s.starts_with("0x") && hex32(&s[2..]));
    hex::decode_to_slice(&s[2..], &mut digest)?;
    Ok(digest)
}

impl<'a> Command<'a> {
    pub fn parse(bytes: &'a [u8]) -> Result<Self> {
        ensure!(bytes.len() <= MAX_COMMAND);
        let cmd: Self = serde_json::from_slice(bytes)?;
        let valid = 1..=MAX_SAFE;
        ensure!(
            valid_replica(cmd.replica_id)
                && valid.contains(&cmd.boot_generation)
                && valid.contains(&cmd.session_generation)
        );
        let boot = cmd.command == Action::Boot;
        let collect = cmd.command == Action::Collect;
        ensure!(
            cmd.ttl_seconds.is_some() == boot
                && cmd.ttl_seconds.is_none_or(|t| (1..=86400).contains(&t))
        );
        ensure!(cmd.key_hash.is_none() == boot && cmd.key_hash.is_none_or(|s| hash(s).is_ok()));
        ensure!(cmd.job_id.is_some() == collect && cmd.job_id.is_none_or(hex32));
        ensure!(
            cmd.attempt_generation.is_some() == collect
                && cmd.attempt_generation.is_none_or(|n| valid.contains(&n))
        );
        ensure!(
            cmd.policy_hash.is_some() == collect && cmd.policy_hash.is_none_or(|s| hash(s).is_ok())
        );
        ensure!(
            cmd.program_limits.is_some() == collect
                && cmd.program_limits.is_none_or(|l| l.valid())
                && cmd.policy.is_some() == collect
                && cmd
                    .policy
                    .is_none_or(|p| p.get().len() <= 65536 && p.get().starts_with('{'))
        );
        Ok(cmd)
    }
}

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub struct Failure(pub u16, pub &'static str);
impl Failure {
    pub fn body(self) -> Value {
        json!({"error":{"code":self.1,"message":"Collector request failed"}})
    }
}
pub const BAD: Failure = Failure(400, "INVALID_REQUEST");
pub const STALE: Failure = Failure(409, "STALE_BOOT_GENERATION");
pub const INVALID: Failure = Failure(400, "INVALID_POLICY");
pub const TIMEOUT: Failure = Failure(504, "UPSTREAM_TIMEOUT");
pub type Outcome<T> = Result<T, Failure>;

pub async fn read_frame(r: &mut (impl AsyncRead + Unpin), max: usize) -> Result<Vec<u8>> {
    let n = r.read_u32().await? as usize;
    ensure!((1..=max.min(MAX_FRAME)).contains(&n));
    let mut buf = vec![0; n];
    r.read_exact(&mut buf).await?;
    Ok(buf)
}
pub async fn write_frame(w: &mut (impl AsyncWrite + Unpin), bytes: &[u8]) -> Result<()> {
    ensure!((1..=MAX_FRAME).contains(&bytes.len()));
    w.write_u32(bytes.len() as u32).await?;
    w.write_all(bytes).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn reject_invalid_length_before_body() {
        for n in [0, (MAX_FRAME + 1) as u32, u32::MAX] {
            let buf = n.to_be_bytes();
            let mut r = buf.as_slice();
            assert!(read_frame(&mut r, MAX_FRAME).await.is_err());
        }
        assert!(
            read_frame(&mut &b"\x00\x00\x00\x02x"[..], MAX_FRAME)
                .await
                .is_err()
        );
    }
    #[test]
    fn command_fields_are_exact() {
        let boot = r#"{"command":"boot","replicaId":"i-0","bootGeneration":1,"sessionGeneration":1,"ttlSeconds":86400}"#;
        assert!(Command::parse(boot.as_bytes()).is_ok());
        for change in [
            "0",
            "86401",
            "null",
            "1.2",
            r#"1,"policy":null"#,
            r#"1,"ttlSeconds":1"#,
            r#"1,"payload":"0x""#,
        ] {
            assert!(Command::parse(boot.replace("86400", change).as_bytes()).is_err());
        }
    }
}
