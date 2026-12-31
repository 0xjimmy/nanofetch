//! NanoFetch session and receipt verification on Solana.
mod curve;
mod message;
mod program;
mod proof;

use curve::{keccak, pairing, sha, swap_g2, G2};
use hex_literal::hex;
use solana_program::{
    account_info::AccountInfo, clock::Clock, program_error::ProgramError, pubkey::Pubkey,
    sysvar::Sysvar,
};

pub use program::{process_instruction, Price, PRICE_FEED};
#[cfg(not(feature = "no-entrypoint"))]
solana_program::entrypoint!(process_instruction);

#[cfg(nanofetch_release_pins)]
include!(concat!(env!("OUT_DIR"), "/release_pins.rs"));

#[cfg(all(not(nanofetch_release_pins), any(test, feature = "test-pins")))]
include!(concat!(env!("OUT_DIR"), "/test_pins.rs"));
#[cfg(all(not(nanofetch_release_pins), any(test, feature = "test-pins")))]
pub const REGISTRY: Pubkey = Pubkey::new_from_array([35; 32]);
#[cfg(all(not(nanofetch_release_pins), any(test, feature = "test-pins")))]
pub const DEPLOYMENT: [u8; 32] =
    hex!("4333ef9a2b793716584c8c83792a68983fd791aab1973d5b3de64a8b1f09a880");
#[cfg(all(not(nanofetch_release_pins), any(test, feature = "test-pins")))]
const MAX_TTL_SECONDS: u64 = 86_400;
#[cfg(all(not(nanofetch_release_pins), any(test, feature = "test-pins")))]
const TRUST: Trust = Trust {
    from: 1_799_913_600_000,
    until: 1_800_172_800_000,
    revoked_at: None,
    revoked_keys: &[],
};

#[cfg(not(any(nanofetch_release_pins, test, feature = "test-pins")))]
compile_error!("Set NANOFETCH_SVM_RELEASE_DIR or enable test-pins for local tests.");

pub const MAX_PAYLOAD: usize = 65_536;
const MAX_MS: u64 = (1 << 53) - 1;

#[repr(u32)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    Encoding = 1,
    Account,
    Clock,
    Lifetime,
    Trust,
    Conflict,
    Key,
    Curve,
    Pairing,
    Hash,
    Freshness,
    Replay,
}

impl From<Error> for ProgramError {
    fn from(error: Error) -> Self {
        Self::Custom(error as u32)
    }
}

pub type Result<T> = core::result::Result<T, Error>;

fn check(ok: bool, err: Error) -> Result<()> {
    if ok {
        Ok(())
    } else {
        Err(err)
    }
}

struct Trust {
    from: u64,
    until: u64,
    revoked_at: Option<u64>,
    revoked_keys: &'static [([u8; 32], u64)],
}

impl Trust {
    fn check(&self, key: &[u8; 32], issued: u64, latest: u64) -> Result<()> {
        check(
            issued >= self.from
                && latest < self.until
                && self.revoked_at.is_none_or(|cutoff| latest < cutoff)
                && !self
                    .revoked_keys
                    .iter()
                    .any(|(k, t)| k == key && latest >= *t),
            Error::Trust,
        )
    }
}

fn clock_ms() -> Result<u64> {
    let seconds = Clock::get().map_err(|_| Error::Clock)?.unix_timestamp;
    to_ms(seconds)
}

fn to_ms(seconds: i64) -> Result<u64> {
    u64::try_from(seconds)
        .ok()
        .and_then(|s| s.checked_mul(1000))
        .filter(|ms| (1..=MAX_MS).contains(ms))
        .ok_or(Error::Clock)
}

fn number(bytes: &[u8]) -> u64 {
    u64::from_be_bytes(bytes.try_into().unwrap())
}

fn session_id(key: &[u8; 32], times: &[u8], now: u64, latest: u64) -> Result<[u8; 32]> {
    check(times.len() == 16, Error::Encoding)?;
    let issued = number(&times[..8]);
    let expires = number(&times[8..]);
    check(
        issued > 0 && issued <= now && now <= latest && latest < expires && expires <= MAX_MS,
        Error::Lifetime,
    )?;
    let ttl = expires - issued;
    check(
        ttl % 1000 == 0 && ttl / 1000 <= MAX_TTL_SECONDS,
        Error::Lifetime,
    )?;
    TRUST.check(key, issued, latest)?;
    sha(&[b"nanofetch:register:v1", &DEPLOYMENT, key, times])
}

pub fn session_address(key: &[u8; 32]) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[b"session", &DEPLOYMENT, key], &REGISTRY)
}

/// Read a bounded payload from an instruction or account. The same slice goes to
/// the schema decoder and to Keccak.
pub fn payload_slice(data: &[u8], offset: usize, length: usize) -> Result<&[u8]> {
    check((1..=MAX_PAYLOAD).contains(&length), Error::Encoding)?;
    let end = offset.checked_add(length).ok_or(Error::Encoding)?;
    data.get(offset..end).ok_or(Error::Encoding)
}

/// The consumer fixes the feed and implements the exact ABI type for that feed.
pub trait Feed: Sized {
    const ID: [u8; 32];
    const MAX_DURATION_MS: u64;
    type Encoded: AsRef<[u8]>;
    fn decode(payload: &[u8]) -> Result<Self>;
    fn encode(&self) -> Self::Encoded;
}

#[derive(Clone, Copy)]
pub struct Limits {
    pub observed_after_ms: Option<u64>,
    pub max_age_ms: u64,
    pub max_future_skew_ms: u64,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Verified<T> {
    pub values: T,
    pub observed_at_ms: u64,
}

/// Verify against the pinned registry and Clock sysvar. The caller must check
/// replay across all keys for this stream before writing state.
pub fn verify_live<T: Feed>(
    session: &AccountInfo,
    receipt: &[u8],
    public_key: &[u8],
    payload: &[u8],
    limits: Limits,
) -> Result<Verified<T>> {
    check(receipt.len() == 176, Error::Encoding)?;
    let key = receipt[..32].try_into().unwrap();
    check(
        session.key == &session_address(key).0
            && session.owner == &REGISTRY
            && !session.executable
            && !session.is_signer
            && !session.is_writable
            && session.lamports() > 0,
        Error::Account,
    )?;
    let times = session.try_borrow_data().map_err(|_| Error::Account)?;
    verify::<T>(&times, receipt, public_key, payload, limits, clock_ms()?)
}

fn verify<T: Feed>(
    times: &[u8],
    receipt: &[u8],
    public_key: &[u8],
    payload: &[u8],
    limits: Limits,
    now: u64,
) -> Result<Verified<T>> {
    check(
        receipt.len() == 176 && (1..=MAX_PAYLOAD).contains(&payload.len()),
        Error::Encoding,
    )?;
    let key = receipt[..32].try_into().unwrap();
    check(&message::key_hash(public_key)? == key, Error::Key)?;
    let start = number(&receipt[32..40]);
    let end = number(&receipt[40..48]);
    let id = session_id(key, times, now, end.max(now))?;
    check(
        start >= number(&times[..8]) && start <= end && end - start <= T::MAX_DURATION_MS,
        Error::Lifetime,
    )?;
    check(
        limits.observed_after_ms.is_none_or(|t| t > 0 && end > t)
            && now.saturating_sub(end) <= limits.max_age_ms
            && end.saturating_sub(now) <= limits.max_future_skew_ms,
        Error::Freshness,
    )?;
    let values = T::decode(payload)?;
    check(values.encode().as_ref() == payload, Error::Encoding)?;
    let digest = sha(&[
        b"nanofetch:receipt:v1",
        &id,
        &T::ID,
        &receipt[32..48],
        &keccak(payload)?,
    ])?;
    signature(&digest, &receipt[48..], &public_key[..256])?;
    Ok(Verified {
        values,
        observed_at_ms: end,
    })
}

fn unpad<const N: usize>(bytes: &[u8]) -> Result<[u8; N]> {
    check(bytes.len() == N / 48 * 64, Error::Encoding)?;
    let mut point = [0; N];
    for (out, field) in point.chunks_exact_mut(48).zip(bytes.chunks_exact(64)) {
        check(field[..16] == [0; 16], Error::Encoding)?;
        out.copy_from_slice(&field[16..]);
    }
    Ok(point)
}

#[inline(never)]
fn signature(digest: &[u8; 32], sig: &[u8], pk: &[u8]) -> Result<()> {
    // Negative BLS12-381 G2 generator in SIMD-0388 big-endian order.
    const NEG_G2: G2 = hex!(
        "13e02b6052719f607dacd3a088274f65596bd0d09920b61ab5da61bbdc7f5049334cf11213945d57e5ac7d055d042b7e"
        "024aa2b2f08f0a91260805272dc51051c6e47ad4fa403b02b4510b647ae3d1770bac0326a805bbefd48056c8c121bdb8"
        "13fa4d4a0ad8b1ce186ed5061789213d993923066dddaf1040bc3ff59f825c78df74f2d75467e25e0f55f8a00fa030ed"
        "0d1b3cc2c7027888be51d9ef691d77bcb679afda66c73f17f9ee3837a55024f78c71363275a75d75d86bab79f74782aa"
    );
    let sig = unpad(sig)?;
    let pk = swap_g2(unpad(pk)?);
    pairing(&[sig, message::hash_to_g1(digest)?], &[NEG_G2, pk])
}

#[cfg(test)]
mod tests;
