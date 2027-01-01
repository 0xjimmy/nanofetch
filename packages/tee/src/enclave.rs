use crate::{fetch::Roots, provider::nitro::Nitro, signing::Sessions, wire::*};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    signal::unix::{SignalKind, signal},
    sync::Semaphore,
    time::{interval, timeout},
};
use tokio_vsock::{VMADDR_CID_ANY, VsockAddr, VsockListener, VsockStream};

struct Enclave {
    signer: Sessions<Nitro>,
    roots: Roots,
    collections: Semaphore,
}

impl Enclave {
    async fn dispatch(&self, bytes: &[u8]) -> Outcome<Value> {
        if bytes == br#"{"command":"health"}"# {
            return Ok(self.signer.health());
        }
        let c = Command::parse(bytes).map_err(|_| BAD)?;
        match c.command {
            Action::Collect => {
                // Limit concurrent response trees independently of control RPCs.
                let _permit = self
                    .collections
                    .try_acquire()
                    .map_err(|_| Failure(503, "COLLECTOR_BUSY"))?;
                self.signer.collect(&c, &self.roots).await
            }
            _ => self.signer.control(&c),
        }
    }
    async fn serve(&self, mut s: VsockStream) -> Result<()> {
        ensure!(s.read_u8().await? == VERSION);
        let bytes = read_frame(&mut s, MAX_COMMAND).await?;
        let (status, body) = match self.dispatch(&bytes).await {
            Ok(body) => (200, body),
            Err(err) => (err.0, err.body()),
        };
        let reply = serde_json::to_vec(&json!({"status":status,"body":body}))?;
        s.write_u8(VERSION).await?;
        write_frame(&mut s, &reply).await
    }
}

pub async fn run() -> Result<()> {
    let ca = hash(option_env!("NANOFETCH_CA_HASH").context("missing CA hash")?)?;
    let release = hash(option_env!("NANOFETCH_RELEASE_TAG").context("missing release tag")?)?;
    let roots = Roots::pinned(include_bytes!(concat!(env!("OUT_DIR"), "/roots.pem")), &ca)?;
    let signer = Sessions::new(Nitro::open()?, release, ca)?;
    let enclave = Arc::new(Enclave {
        signer,
        roots,
        collections: Semaphore::new(2),
    });
    let listener = VsockListener::bind(VsockAddr::new(VMADDR_CID_ANY, COMMAND_PORT))?;
    let capacity = Arc::new(Semaphore::new(CAPACITY));
    let mut expiry = interval(Duration::from_millis(100));
    let mut terminate = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    let result = loop {
        tokio::select! {
            _=terminate.recv()=>break Ok(()),
            _=interrupt.recv()=>break Ok(()),
            _=expiry.tick()=>enclave.signer.expire(),
            socket=listener.accept()=>{
                let (s,peer)=match socket{Ok(socket)=>socket,Err(err)=>break Err(err.into())};
                if peer.cid()!=3{continue}
                let Ok(permit)=capacity.clone().try_acquire_owned() else{continue};
                let app=enclave.clone();
                tokio::spawn(async move{
                    let _permit=permit;
                    let _=timeout(DEADLINE,app.serve(s)).await;
                });
            }
        }
    };
    enclave.signer.shutdown();
    result
}
