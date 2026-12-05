use anyhow::{ensure, Result};
use provekit_common::NoirProof;

pub fn check_statement(proof: &NoirProof, expected: &str) -> Result<()> {
    let fields: Vec<_> = expected.split_whitespace().collect();
    ensure!(fields.len() == 7, "expected seven NanoFetch public inputs");
    let actual: Vec<_> = proof
        .public_inputs
        .0
        .iter()
        .map(ToString::to_string)
        .collect();
    ensure!(actual == fields, "proof and expected statement differ");
    Ok(())
}
