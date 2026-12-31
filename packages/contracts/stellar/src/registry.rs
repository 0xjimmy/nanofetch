use crate::{proof, Data, Error};
use soroban_sdk::{contracttype, Address, Bytes, BytesN, Env};

const MAX_MS: u64 = (1 << 53) - 1;

#[contracttype]
#[derive(Clone)]
pub struct Config {
    pub deployment_id: BytesN<32>,
    pub feed_id: BytesN<32>,
    pub revoker: Address,
    pub keyset_v1: bool,
    pub max_ttl_seconds: u32,
    pub trusted_from_ms: u64,
    pub trusted_until_ms: u64,
    pub max_request_duration_ms: u64,
    pub max_age_ms: u64,
    pub max_future_skew_ms: u64,
}

impl Config {
    pub fn validate(&self) -> Result<(), Error> {
        if self.deployment_id == [0; 32]
            || self.feed_id == [0; 32]
            || self.max_ttl_seconds == 0
            || self.trusted_from_ms == 0
            || self.trusted_from_ms >= self.trusted_until_ms
            || self.trusted_until_ms > MAX_MS
            || !(1..=MAX_MS).contains(&self.max_request_duration_ms)
            || self.max_age_ms > MAX_MS
            || self.max_future_skew_ms > MAX_MS
        {
            return Err(Error::Configuration);
        }
        Ok(())
    }

    pub fn load(env: &Env) -> Self {
        env.storage().instance().get(&Data::Config).unwrap()
    }
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Session {
    pub issued_at_ms: u64,
    pub expires_at_ms: u64,
}

pub fn clock(env: &Env) -> Result<u64, Error> {
    env.ledger()
        .timestamp()
        .checked_mul(1000)
        .filter(|v| (1..=MAX_MS).contains(v))
        .ok_or(Error::Lifetime)
}

impl Session {
    pub fn live_id(
        &self,
        env: &Env,
        config: &Config,
        key: &BytesN<32>,
        now: u64,
        observed: u64,
    ) -> Result<BytesN<32>, Error> {
        let latest = now.max(observed);
        if self.issued_at_ms == 0
            || self.issued_at_ms > now
            || latest >= self.expires_at_ms
            || self.expires_at_ms > MAX_MS
        {
            return Err(Error::Lifetime);
        }
        let ttl = self.expires_at_ms - self.issued_at_ms;
        if !ttl.is_multiple_of(1000) || ttl / 1000 > u64::from(config.max_ttl_seconds) {
            return Err(Error::Lifetime);
        }
        if self.issued_at_ms < config.trusted_from_ms || latest >= config.trusted_until_ms {
            return Err(Error::Untrusted);
        }
        for scope in [None, Some(key.clone())] {
            let cutoff: Option<u64> = env.storage().persistent().get(&Data::Cutoff(scope));
            if cutoff.is_some_and(|end| latest >= end) {
                return Err(Error::Untrusted);
            }
        }
        let mut bytes = Bytes::from_slice(env, b"nanofetch:register:v1");
        bytes.append(config.deployment_id.as_ref());
        bytes.append(key.as_ref());
        bytes.extend_from_slice(&self.issued_at_ms.to_be_bytes());
        bytes.extend_from_slice(&self.expires_at_ms.to_be_bytes());
        Ok(env.crypto().sha256(&bytes).into())
    }
}

pub fn register(
    env: &Env,
    key: BytesN<32>,
    session: Session,
    proof: BytesN<576>,
) -> Result<(), Error> {
    let now = clock(env)?;
    let id = session.live_id(env, &Config::load(env), &key, now, now)?;
    let slot = Data::Session(key);
    let old: Option<Session> = env.storage().persistent().get(&slot);
    if old.as_ref().is_some_and(|value| value != &session) {
        return Err(Error::Conflict);
    }
    let verifier = env.storage().instance().get(&Data::Verifier).unwrap();
    proof::verify(env, &verifier, &id, &proof)?;
    if old.is_none() {
        env.storage().persistent().set(&slot, &session);
    }
    Ok(())
}

pub fn revoke(env: &Env, key: Option<BytesN<32>>, cutoff: u64) -> Result<(), Error> {
    Config::load(env).revoker.require_auth();
    let slot = Data::Cutoff(key);
    let old: Option<u64> = env.storage().persistent().get(&slot);
    if !(1..=MAX_MS).contains(&cutoff) || old.is_some_and(|value| cutoff >= value) {
        return Err(Error::Untrusted);
    }
    env.storage().persistent().set(&slot, &cutoff);
    Ok(())
}
