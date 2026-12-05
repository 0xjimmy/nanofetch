use anyhow::{bail, Result};
use nanofetch_provekit_bench::check_statement;
use provekit_common::{file::read, NoirProof, Verifier};
use provekit_verifier::Verify;
use std::{env, fs, io::BufReader, path::Path};

fn main() -> Result<()> {
    let args: Vec<_> = env::args_os().skip(1).collect();
    let [vk, proof, expected] = args.as_slice() else {
        bail!("usage: verify-proof TRUSTED_VERIFIER_KEY PROOF EXPECTED_INPUTS");
    };
    let path = Path::new(proof);
    let proof: NoirProof = if path.extension().is_some_and(|ext| ext == "json") {
        serde_json::from_reader(BufReader::new(fs::File::open(path)?))?
    } else {
        read(path)?
    };
    check_statement(&proof, &fs::read_to_string(expected)?)?;
    let mut verifier: Verifier = read(Path::new(vk))?;
    verifier.verify(&proof)
}
