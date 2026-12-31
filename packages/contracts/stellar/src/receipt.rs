use crate::{registry, Config, Data, Error, Price, Session};
use soroban_sdk::{contracttype, Bytes, BytesN, Env};

const DOMAIN: &[u8] = b"nanofetch:receipt:v1";

#[contracttype]
#[derive(Clone)]
pub struct Observation {
    pub key_hash: BytesN<32>,
    pub started_at_ms: u64,
    pub observed_at_ms: u64,
    pub payload: BytesN<64>,
}

pub fn root(env: &Env, bls: BytesN<32>, ml: BytesN<32>) -> BytesN<32> {
    let mut root = Bytes::from_slice(env, b"nanofetch:keyset:v1");
    root.append(bls.as_ref());
    root.append(ml.as_ref());
    env.crypto().keccak256(&root).into()
}

fn key_hash(
    env: &Env,
    keyset: bool,
    pk: &BytesN<1952>,
    sibling: Option<BytesN<32>>,
) -> Result<BytesN<32>, Error> {
    let crypto = env.crypto();
    match (keyset, sibling) {
        (false, None) => Ok(crypto.keccak256(pk.as_ref()).into()),
        (true, Some(bls)) => {
            let mut leaf = Bytes::from_slice(env, b"nanofetch:key:v1:ml-dsa-65-v1");
            leaf.append(pk.as_ref());
            Ok(root(env, bls, crypto.keccak256(&leaf).into()))
        }
        _ => Err(Error::Key),
    }
}

pub fn verify(
    env: &Env,
    obs: Observation,
    pk: BytesN<1952>,
    sig: BytesN<3309>,
    sibling: Option<BytesN<32>>,
) -> Result<Price, Error> {
    let config = Config::load(env);
    if key_hash(env, config.keyset_v1, &pk, sibling)? != obs.key_hash {
        return Err(Error::Key);
    }
    let (price, digest) = message(env, &config, obs)?;
    // CAP-0087 traps on malformed encodings and invalid signatures.
    env.crypto()
        .ml_dsa_65_verify(&pk, &digest, &sig, &Bytes::from_slice(env, DOMAIN));
    Ok(price)
}

pub fn message(env: &Env, config: &Config, obs: Observation) -> Result<(Price, Bytes), Error> {
    let session: Session = env
        .storage()
        .persistent()
        .get(&Data::Session(obs.key_hash.clone()))
        .ok_or(Error::UnknownSession)?;
    let start = obs.started_at_ms;
    let end = obs.observed_at_ms;
    if start < session.issued_at_ms || start > end || end - start > config.max_request_duration_ms {
        return Err(Error::Duration);
    }
    let now = registry::clock(env)?;
    let id = session.live_id(env, config, &obs.key_hash, now, end)?;
    if now.saturating_sub(end) > config.max_age_ms
        || end.saturating_sub(now) > config.max_future_skew_ms
    {
        return Err(Error::Stale);
    }
    let price = Price::decode(&obs.payload, end)?;
    let mut message = Bytes::from_slice(env, DOMAIN);
    message.append(id.as_ref());
    message.append(config.feed_id.as_ref());
    message.extend_from_slice(&start.to_be_bytes());
    message.extend_from_slice(&end.to_be_bytes());
    message.append(
        env.crypto()
            .keccak256(obs.payload.as_ref())
            .to_bytes()
            .as_ref(),
    );
    Ok((price, env.crypto().sha256(&message).into()))
}
