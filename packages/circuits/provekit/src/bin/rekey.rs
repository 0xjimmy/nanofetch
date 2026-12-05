use anyhow::{ensure, Context, Result};
use provekit_common::{
    file::{read, write},
    Prover, Verifier, WhirZkConfig,
};
use std::{env, path::Path};
use whir::{
    hash::{BLAKE3, SHA2},
    parameters::ProtocolParameters,
};

// Match the published v1.0.3 configuration first. Change one parameter per trial.
fn main() -> Result<()> {
    let args: Vec<_> = env::args_os().skip(1).collect();
    let [variant, pk, vk, out_pk, out_vk] = args.as_slice() else {
        anyhow::bail!("usage: rekey blake3|rate3|rate4 STOCK_PK STOCK_VK OUTPUT_PK OUTPUT_VK");
    };
    let mut prover: Prover = read(Path::new(pk))?;
    let mut verifier: Verifier = read(Path::new(vk))?;
    let scheme = &mut prover.whir_for_witness;
    let verifier_scheme = verifier
        .whir_for_witness
        .as_mut()
        .context("missing verifier scheme")?;
    ensure!(
        scheme == verifier_scheme,
        "keys belong to different schemes"
    );
    let mut params = ProtocolParameters {
        unique_decoding: false,
        security_level: 128,
        pow_bits: 10,
        initial_folding_factor: 3,
        folding_factor: 3,
        starting_log_inv_rate: 2,
        batch_size: 1,
        hash_id: SHA2,
    };
    ensure!(
        WhirZkConfig::new(scheme.m, &params) == scheme.whir_witness,
        "expected stock WHIR configuration"
    );
    match variant.to_str() {
        Some("blake3") => params.hash_id = BLAKE3,
        Some("rate3") => params.starting_log_inv_rate = 3,
        Some("rate4") => params.starting_log_inv_rate = 4,
        _ => anyhow::bail!("unknown WHIR parameter trial"),
    }
    scheme.whir_witness = WhirZkConfig::new(scheme.m, &params);
    verifier_scheme.whir_witness = scheme.whir_witness.clone();
    write(&prover, Path::new(out_pk))?;
    write(&verifier, Path::new(out_vk))
}
