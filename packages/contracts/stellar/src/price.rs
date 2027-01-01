use crate::Error;
use soroban_sdk::{contracttype, Bytes};

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Price {
    pub price: u128,
    pub trade_time_ms: u64,
    pub observed_at_ms: u64,
}

impl Price {
    /// Decode a NanoFetch ABI price payload.
    ///
    /// Curated V1 feeds encode one `uint128` as 32 bytes: 16 zero padding bytes
    /// followed by 16 big-endian price bytes. Those feeds have no separate
    /// exchange trade timestamp, so `trade_time_ms` is `0`.
    ///
    /// The two-word layout is 64 bytes: `(uint128 price, uint64 trade_time_ms)`
    /// with 16 zero bytes before the price and 24 zero bytes before the time.
    /// Any other length, or nonzero padding, returns [`Error::Encoding`].
    pub fn decode(payload: &Bytes, observed_at_ms: u64) -> Result<Self, Error> {
        match payload.len() {
            32 => {
                let mut raw = [0u8; 32];
                payload.copy_into_slice(&mut raw);
                if raw[..16] != [0; 16] {
                    return Err(Error::Encoding);
                }
                Ok(Self {
                    price: u128::from_be_bytes(raw[16..].try_into().unwrap()),
                    trade_time_ms: 0,
                    observed_at_ms,
                })
            }
            64 => {
                let mut raw = [0u8; 64];
                payload.copy_into_slice(&mut raw);
                if raw[..16] != [0; 16] || raw[32..56] != [0; 24] {
                    return Err(Error::Encoding);
                }
                Ok(Self {
                    price: u128::from_be_bytes(raw[16..32].try_into().unwrap()),
                    trade_time_ms: u64::from_be_bytes(raw[56..].try_into().unwrap()),
                    observed_at_ms,
                })
            }
            _ => Err(Error::Encoding),
        }
    }
}
