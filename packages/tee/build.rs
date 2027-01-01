use std::{env, fs, path::PathBuf};

fn main() {
    println!("cargo:rerun-if-env-changed=NANOFETCH_CA_BUNDLE");
    let output = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("roots.pem");
    match env::var_os("NANOFETCH_CA_BUNDLE") {
        Some(path) if env::var_os("CARGO_FEATURE_ENCLAVE").is_some() => {
            let path = PathBuf::from(path).canonicalize().expect("CA bundle path");
            println!("cargo:rerun-if-changed={}", path.display());
            fs::copy(path, output).expect("read CA bundle");
        }
        _ => fs::write(output, []).expect("create empty CA bundle"),
    }
}
