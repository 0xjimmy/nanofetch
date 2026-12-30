mod canonical;
mod http;
mod relay;

use crate::wire::*;
use anyhow::{Result, ensure};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{env, net::Ipv4Addr, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{Mutex, Semaphore},
    time::timeout,
};
use tokio_vsock::{VMADDR_CID_ANY, VsockAddr, VsockListener, VsockStream};

const UNAVAILABLE: Failure = Failure(503, "ENCLAVE_UNAVAILABLE");
struct Parent {
    replica: String,
    cid: u32,
    token: [u8; 32],
    pending: Mutex<Option<Value>>,
}

impl Parent {
    async fn exchange(&self, request: &[u8]) -> Result<Value> {
        let mut stream = VsockStream::connect(VsockAddr::new(self.cid, COMMAND_PORT)).await?;
        ensure!(stream.peer_addr()?.cid() == self.cid);
        stream.write_u8(VERSION).await?;
        write_frame(&mut stream, request).await?;
        ensure!(stream.read_u8().await? == VERSION);
        let bytes = read_frame(&mut stream, MAX_FRAME).await?;
        Ok(serde_json::from_slice(&bytes)?)
    }

    async fn rpc(&self, request: &[u8]) -> Outcome<Value> {
        let mut reply = self.exchange(request).await.map_err(|_| UNAVAILABLE)?;
        let body = reply["body"].take();
        let status = reply["status"].as_u64().ok_or(UNAVAILABLE)?;
        if status == 200 && body["ok"] == true {
            return Ok(body);
        }
        let code = body["error"]["code"].as_str().ok_or(UNAVAILABLE)?;
        let failure = match code {
            "KEY_SLOTS_FULL" => Failure(409, "KEY_SLOTS_FULL"),
            "KEY_RETIRED" => Failure(409, "KEY_RETIRED"),
            "KEY_EXPIRED" => Failure(409, "KEY_EXPIRED"),
            "KEY_UNKNOWN" => Failure(409, "KEY_UNKNOWN"),
            "STALE_BOOT_GENERATION" => STALE,
            "INVALID_POLICY" => INVALID,
            "INVALID_REQUEST" => BAD,
            "GUARD_FAILED" => Failure(422, "GUARD_FAILED"),
            "EVALUATION_FAILED" => Failure(422, "EVALUATION_FAILED"),
            "UPSTREAM_FAILED" => Failure(502, "UPSTREAM_FAILED"),
            "UPSTREAM_TIMEOUT" => TIMEOUT,
            "COLLECTOR_BUSY" => Failure(503, "COLLECTOR_BUSY"),
            "NSM_UNAVAILABLE" => Failure(503, "NSM_UNAVAILABLE"),
            _ => UNAVAILABLE,
        };
        Err(failure)
    }

    async fn dispatch(&self, bytes: &[u8]) -> Outcome<Value> {
        let cmd = if bytes.is_empty() {
            None
        } else {
            Some(Command::parse(bytes).map_err(|_| BAD)?)
        };
        if cmd.as_ref().is_some_and(|c| c.replica_id != self.replica) {
            return Err(STALE);
        }
        let mut health = self.rpc(br#"{"command":"health"}"#).await?;
        let Some(cmd) = cmd else {
            health["replicaId"] = self.replica.clone().into();
            health["enclaveCid"] = self.cid.into();
            return Ok(health);
        };
        if health["bootGeneration"] != cmd.boot_generation {
            return Err(STALE);
        }
        let frame = canonical::encode(bytes).map_err(|_| INVALID)?;
        if cmd.command == Action::Collect {
            return self.rpc(&frame).await;
        }
        // Serialize control messages. Retry a lost response against the same
        // pending generation. A restart invalidates all cached evidence.
        let mut cache = self.pending.lock().await;
        if cmd.command == Action::Boot {
            if let Some(old) = cache.as_ref()
                && old["bootGeneration"] == cmd.boot_generation
                && old["sessionGeneration"] == cmd.session_generation
                && health["keys"].as_array().is_some_and(|keys| {
                    keys.iter()
                        .any(|k| k["state"] == "pending" && k["keyHash"] == old["keyHash"])
                })
            {
                if old["ttlSeconds"] != cmd.ttl_seconds.unwrap() {
                    return Err(BAD);
                }
                return Ok(old.clone());
            }
            let reply = self.rpc(&frame).await?;
            *cache = Some(reply.clone());
            return Ok(reply);
        }
        let reply = self.rpc(&frame).await?;
        if cache
            .as_ref()
            .is_some_and(|old| old["keyHash"] == cmd.key_hash.unwrap())
        {
            *cache = None
        }
        Ok(reply)
    }

    async fn serve(&self, mut stream: TcpStream) {
        let result = timeout(DEADLINE, async {
            let bytes = timeout(Duration::from_secs(4), http::read(&mut stream, &self.token))
                .await
                .map_err(|_| TIMEOUT)??;
            self.dispatch(&bytes).await
        })
        .await
        .unwrap_or(Err(TIMEOUT));
        let _ = timeout(Duration::from_secs(2), http::reply(&mut stream, result)).await;
    }
}

pub async fn run() -> Result<()> {
    let ip: Ipv4Addr = env::var("NANOFETCH_PARENT_ADDR")?.parse()?;
    ensure!(ip.is_private(), "private interface required");
    let replica = env::var("NANOFETCH_REPLICA_ID")?;
    ensure!(valid_replica(&replica));
    let cid = env::var("NANOFETCH_ENCLAVE_CID")
        .unwrap_or_else(|_| "16".into())
        .parse::<u32>()?;
    ensure!((4..u32::MAX).contains(&cid));
    let secret = env::var("NANOFETCH_COLLECTOR_TOKEN")?;
    ensure!(
        (32..=1024).contains(&secret.len()) && secret.bytes().all(|b| b.is_ascii_graphic()),
        "invalid token"
    );
    let token = Sha256::new()
        .chain_update(b"Bearer ")
        .chain_update(secret.as_bytes())
        .finalize()
        .into();
    drop(secret);
    let parent = Arc::new(Parent {
        replica,
        cid,
        token,
        pending: Mutex::new(None),
    });
    let listener = TcpListener::bind((ip, 8080)).await?;
    let relay = VsockListener::bind(VsockAddr::new(VMADDR_CID_ANY, RELAY_PORT))?;
    let jobs = Arc::new(Semaphore::new(CAPACITY));
    let streams = Arc::new(Semaphore::new(CAPACITY));
    loop {
        tokio::select! {
            socket=listener.accept()=>{
                let (s,peer)=socket?;
                if !matches!(peer.ip(),std::net::IpAddr::V4(a) if a.is_private()){continue}
                let Ok(permit)=jobs.clone().try_acquire_owned() else {continue};
                let p=parent.clone();
                tokio::spawn(async move{let _permit=permit;p.serve(s).await;});
            }
            socket=relay.accept()=>{
                let (s,peer)=socket?;
                if peer.cid()!=cid{continue}
                let Ok(permit)=streams.clone().try_acquire_owned() else {continue};
                tokio::spawn(async move{let _permit=permit;let _=timeout(DEADLINE,relay::forward(s)).await;});
            }
        }
    }
}
