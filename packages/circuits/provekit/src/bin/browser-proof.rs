use anyhow::{bail, ensure, Result};
use provekit_common::{
    file::{read, write},
    NoirProof,
};
use std::{env, ffi::OsStr, path::Path};

fn main() -> Result<()> {
    let args: Vec<_> = env::args_os().skip(1).collect();
    let [input, output] = args.as_slice() else {
        bail!("usage: browser-proof PROOF.np OUTPUT.json");
    };
    ensure!(
        Path::new(output).extension() == Some(OsStr::new("json")),
        "output must be JSON"
    );
    let proof: NoirProof = read(Path::new(input))?;
    write(&proof, Path::new(output))
}
