use crate::Error;
use soroban_sdk::{contracttype, BytesN};

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Price {
    pub price: u128,
    pub trade_time_ms: u64,
    pub observed_at_ms: u64,
}

impl Price {
    pub fn decode(payload: &BytesN<64>, observed_at_ms: u64) -> Result<Self, Error> {
        let raw = payload.to_array();
        if raw[..16] != [0; 16] || raw[32..56] != [0; 24] {
            return Err(Error::Encoding);
        }
        Ok(Self {
            price: u128::from_be_bytes(raw[16..32].try_into().unwrap()),
            trade_time_ms: u64::from_be_bytes(raw[56..].try_into().unwrap()),
            observed_at_ms,
        })
    }
}
