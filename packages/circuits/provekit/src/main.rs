use anyhow::{ensure, Context, Result};
use nanofetch_provekit_bench::check_statement;
use provekit_common::{
    file::{read, write},
    NoirProof, Prover, Verifier,
};
use provekit_prover::Prove;
use provekit_verifier::Verify;
use std::{env, fs, path::Path, time::Instant};

fn main() -> Result<()> {
    let args: Vec<_> = env::args_os().skip(1).collect();
    ensure!(
        args.len() == 6,
        "usage: bench PROVER_KEY VERIFIER_KEY WITNESS EXPECTED_INPUTS OUTPUT REPETITIONS"
    );
    let [pk, vk, witness, expected, output, count] = args.as_slice() else {
        unreachable!()
    };
    let count: usize = count.to_str().context("invalid count")?.parse()?;
    ensure!(count > 0, "at least one repetition required");
    let expected = fs::read_to_string(expected)?;
    for i in 1..=count {
        let refill = Instant::now();
        let job: Prover = read(Path::new(pk))?;
        let refill_ms = refill.elapsed().as_millis();
        if i == 1 {
            let (constraints, witnesses) = job.size();
            println!("constraints={constraints} witnesses={witnesses}");
        }
        let start = Instant::now();
        let proof = job.prove_with_toml(Path::new(witness))?;
        let proved_ms = start.elapsed().as_millis();
        write(&proof, Path::new(output))?;
        let online_ms = start.elapsed().as_millis();
        let proof: NoirProof = read(Path::new(output))?;
        check_statement(&proof, &expected)?;
        let mut verifier: Verifier = read(Path::new(vk))?;
        let config = verifier.whir_for_witness.clone();
        let verify_start = Instant::now();
        verifier.verify(&proof)?;
        let verify_ms = verify_start.elapsed().as_millis();
        println!("sample={i} refill_ms={refill_ms} prove_ms={proved_ms} online_ms={online_ms} verify_ms={verify_ms} proof_bytes={}",
                 fs::metadata(output)?.len());
        if i == 1 {
            let mut changed = proof;
            changed.public_inputs.0[0] += provekit_common::FieldElement::from(1u64);
            verifier.whir_for_witness = config.clone();
            ensure!(
                verifier.verify(&changed).is_err(),
                "changed public input passed verification"
            );
        }
    }
    Ok(())
}
