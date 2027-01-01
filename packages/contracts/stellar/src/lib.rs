#![no_std]

mod bls;
mod price;
mod proof;
mod receipt;
mod registry;
#[cfg(test)]
mod tests;

pub use price::Price;
pub use receipt::Observation;
pub use registry::{Config, Session};
use soroban_sdk::{contract, contracterror, contractimpl, contracttype, BytesN, Env};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    Configuration = 1,
    Lifetime = 2,
    Untrusted = 3,
    Conflict = 4,
    InvalidProof = 5,
    UnknownSession = 6,
    Key = 7,
    Duration = 8,
    Stale = 9,
    Replay = 10,
    Encoding = 11,
    Signature = 12,
}

#[contracttype]
enum Data {
    Config,
    Verifier,
    Session(BytesN<32>),
    Cutoff(Option<BytesN<32>>),
    Latest,
}

#[contract]
pub struct NanoFetch;

#[contractimpl]
impl NanoFetch {
    /// The deployment transaction pins the verifier and policy for this instance.
    pub fn __constructor(env: Env, config: Config, verifier: BytesN<1440>) -> Result<(), Error> {
        config.validate()?;
        env.storage().instance().set(&Data::Config, &config);
        env.storage().instance().set(&Data::Verifier, &verifier);
        Ok(())
    }

    pub fn register(
        env: Env,
        key_hash: BytesN<32>,
        session: Session,
        proof: BytesN<576>,
    ) -> Result<(), Error> {
        registry::register(&env, key_hash, session, proof)
    }

    pub fn session(env: Env, key_hash: BytesN<32>) -> Option<Session> {
        env.storage().persistent().get(&Data::Session(key_hash))
    }

    /// None revokes the whole deployment. A later call can only lower the cutoff.
    pub fn revoke(env: Env, key_hash: Option<BytesN<32>>, cutoff_ms: u64) -> Result<(), Error> {
        registry::revoke(&env, key_hash, cutoff_ms)
    }

    /// Read-only verification. Only consume_price advances the stream.
    pub fn verify_observation_mldsa65(
        env: Env,
        observation: Observation,
        pk_mldsa: BytesN<1952>,
        sig_mldsa: BytesN<3309>,
        sibling_leaf_bls: Option<BytesN<32>>,
    ) -> Result<Price, Error> {
        receipt::verify(&env, observation, pk_mldsa, sig_mldsa, sibling_leaf_bls)
    }

    /// Compare the BLS branch of a dual-key receipt without updating the price.
    pub fn verify_observation_bls(
        env: Env,
        observation: Observation,
        pk_bls: BytesN<256>,
        sig_bls: BytesN<128>,
        sibling_leaf_mldsa: BytesN<32>,
    ) -> Result<Price, Error> {
        bls::verify(&env, observation, pk_bls, sig_bls, sibling_leaf_mldsa)
    }

    /// Accepts a 32-byte curated `uint128` payload or a 64-byte `(uint128, uint64)` payload.
    pub fn consume_price(
        env: Env,
        observation: Observation,
        pk_mldsa: BytesN<1952>,
        sig_mldsa: BytesN<3309>,
        sibling_leaf_bls: Option<BytesN<32>>,
    ) -> Result<Price, Error> {
        let price = receipt::verify(&env, observation, pk_mldsa, sig_mldsa, sibling_leaf_bls)?;
        if Self::latest(env.clone()).is_some_and(|old| price.observed_at_ms <= old.observed_at_ms) {
            return Err(Error::Replay);
        }
        env.storage().instance().set(&Data::Latest, &price);
        Ok(price)
    }

    pub fn latest(env: Env) -> Option<Price> {
        env.storage().instance().get(&Data::Latest)
    }
}
