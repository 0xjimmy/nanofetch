//! Only the measured binary selects a provider. No runtime provider selection.
pub mod nitro;
use anyhow::Result;
use zeroize::Zeroizing;

pub struct Evidence {
    pub timestamp: u64,
    pub document: Vec<u8>,
}

pub trait TeeProvider: Send {
    fn random(&self) -> Result<Zeroizing<Vec<u8>>>;
    fn read(&self, data: Option<&[u8; 32]>) -> Result<Evidence>;
    fn deployment(&self, release: &[u8; 32], ca: &[u8; 32]) -> [u8; 32];
}
