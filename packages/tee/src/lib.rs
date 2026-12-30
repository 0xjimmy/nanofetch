#[cfg(feature = "policy")]
pub mod abi;
#[cfg(feature = "policy")]
pub mod dsl;
pub mod limits;
#[cfg(feature = "policy")]
pub mod policy;

#[cfg(all(feature = "enclave", feature = "parent", not(debug_assertions)))]
compile_error!("Build each release binary with its own features");

#[cfg(feature = "enclave")]
pub mod enclave;
#[cfg(feature = "enclave")]
mod fetch;
#[cfg(feature = "parent")]
pub mod parent;
#[cfg(feature = "enclave")]
mod provider;
#[cfg(feature = "enclave")]
mod signing;
#[cfg(any(feature = "parent", feature = "enclave"))]
mod wire;
