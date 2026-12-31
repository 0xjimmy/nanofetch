use std::{env, fs, path::PathBuf};

fn setting(name: &str) -> Option<String> {
    let name = format!("NANOFETCH_SVM_{name}");
    println!("cargo:rerun-if-env-changed={name}");
    env::var_os(&name).map(|s| s.into_string().expect("expected UTF-8 release setting"))
}

fn required(name: &str) -> String {
    setting(name).unwrap_or_else(|| panic!("missing NANOFETCH_SVM_{name}"))
}

fn hex32(s: &str) -> [u8; 32] {
    assert!(
        s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')),
        "expected 64 lowercase hex digits"
    );
    std::array::from_fn(|i| u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap())
}

fn hash(s: &str) -> [u8; 32] {
    hex32(s.strip_prefix("0x").expect("missing 0x prefix"))
}

fn positive(s: &str) -> u64 {
    assert!(
        s.bytes().all(|b| b.is_ascii_digit()),
        "expected decimal digits"
    );
    let n: u64 = s.parse().expect("expected an unsigned integer");
    assert!(n > 0 && n < (1 << 53), "value outside safe integer range");
    n
}

fn main() {
    let test_key = hex32("1b84aa9826f63a505fadfa2dc8c1b5c810272719fa3e0a27eab50dd1a6db64a3");
    let dual_test_key = hex32("a416f5af7ef1a197d69bd480dd35eab2b7c83d72a5c198607fa7a3bc94758553");
    let binding = setting("KEY_BINDING");
    let Some(dir) = setting("RELEASE_DIR") else {
        if (env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("solana")
            || env::var("PROFILE").as_deref() == Ok("release"))
            && env::var_os("CARGO_FEATURE_TEST_PINS").is_none()
        {
            panic!(
                "refusing to build a release with synthetic pins; set NANOFETCH_SVM_RELEASE_DIR"
            );
        }
        let (path, expected, width) = match binding.as_deref() {
            None | Some("single-keccak256") => ("../testdata/compact.key", test_key, 256),
            Some("keyset-v1") => ("../testdata/dual/compact.key", dual_test_key, 288),
            _ => panic!("invalid test key binding"),
        };
        println!("cargo:rerun-if-changed={path}");
        let fixture = fs::read(path).expect("missing test key");
        assert_eq!(sha256(&fixture), expected);
        let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
        fs::write(
            out.join("test_pins.rs"),
            format!(
                "const KEY_BYTES: usize = {width};
const VK: &[u8; 1440] = &{fixture:?};
const VK_HASH: [u8; 32] = {expected:?};"
            ),
        )
        .unwrap();
        return;
    };
    assert!(
        !dir.is_empty() && !dir.contains(['\r', '\n']),
        "invalid release directory"
    );
    let key_bytes = match binding.expect("missing NANOFETCH_SVM_KEY_BINDING").as_str() {
        "single-keccak256" => 256,
        "keyset-v1" => 288,
        _ => panic!("invalid key binding"),
    };
    let program = hex32(&required("PROGRAM_ID"));
    let deployment = hash(&required("DEPLOYMENT_ID"));
    let vk_hash = hash(&required("VK_SHA256"));
    assert!(
        program != [0; 32] && program != [35; 32],
        "invalid or test program ID"
    );
    assert_ne!(deployment, [0; 32], "zero deployment ID");
    assert_ne!(
        deployment,
        hex32("4333ef9a2b793716584c8c83792a68983fd791aab1973d5b3de64a8b1f09a880"),
        "test deployment"
    );
    assert_ne!(vk_hash, test_key, "test key");
    assert_ne!(vk_hash, dual_test_key, "test key");

    let from = positive(&required("TRUST_FROM_MS"));
    let until = positive(&required("TRUST_UNTIL_MS"));
    let ttl = positive(&required("MAX_TTL_SECONDS"));
    assert!(
        from < until && ttl <= 86_400,
        "invalid trust interval or TTL"
    );
    let revoked_at = setting("REVOKED_AT_MS").as_deref().map(positive);
    let mut revoked_keys = Vec::new();
    if let Some(list) = setting("REVOKED_KEYS") {
        for entry in list.split(',') {
            let (key, cutoff) = entry.split_once('@').expect("expected key@ms");
            revoked_keys.push((hash(key), positive(cutoff)));
        }
    }

    let path = PathBuf::from(dir).join("compact.key");
    println!("cargo:rerun-if-changed={}", path.display());
    let key = fs::read(path).expect("cannot read compact.key");
    assert_eq!(key.len(), 1440, "invalid compact.key length");
    assert_eq!(sha256(&key), vk_hash, "compact.key SHA-256 mismatch");
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    fs::write(
        out.join("release_pins.rs"),
        format!(
            r#"
const KEY_BYTES: usize = {key_bytes};
pub const REGISTRY: Pubkey = Pubkey::new_from_array({program:?});
pub const DEPLOYMENT: [u8; 32] = {deployment:?};
const MAX_TTL_SECONDS: u64 = {ttl};
const TRUST: Trust = Trust {{
    from: {from}, until: {until}, revoked_at: {revoked_at:?}, revoked_keys: &{revoked_keys:?},
}};
const VK: &[u8; 1440] = &{key:?};
const VK_HASH: [u8; 32] = {vk_hash:?};
"#
        ),
    )
    .unwrap();
    println!("cargo:rustc-cfg=nanofetch_release_pins");
}

// FIPS 180-4, section 6.2. The build script has no crate dependencies.
fn sha256(input: &[u8]) -> [u8; 32] {
    use std::num::Wrapping as W;
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut state = [
        0x6a09e667u32,
        0xbb67ae85,
        0x3c6ef372,
        0xa54ff53a,
        0x510e527f,
        0x9b05688c,
        0x1f83d9ab,
        0x5be0cd19,
    ]
    .map(W);
    let mut data = input.to_vec();
    data.push(0x80);
    while data.len() % 64 != 56 {
        data.push(0);
    }
    data.extend_from_slice(&(input.len() as u64 * 8).to_be_bytes());
    for block in data.chunks_exact(64) {
        let mut w = [W(0u32); 64];
        for (word, bytes) in w.iter_mut().zip(block.chunks_exact(4)) {
            *word = W(u32::from_be_bytes(bytes.try_into().unwrap()));
        }
        for i in 16..64 {
            let x = w[i - 15].0;
            let y = w[i - 2].0;
            let s0 = x.rotate_right(7) ^ x.rotate_right(18) ^ (x >> 3);
            let s1 = y.rotate_right(17) ^ y.rotate_right(19) ^ (y >> 10);
            w[i] = w[i - 16] + W(s0) + w[i - 7] + W(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = state;
        for i in 0..64 {
            let s1 = W(e.0.rotate_right(6) ^ e.0.rotate_right(11) ^ e.0.rotate_right(25));
            let s0 = W(a.0.rotate_right(2) ^ a.0.rotate_right(13) ^ a.0.rotate_right(22));
            let t1 = h + s1 + ((e & f) ^ (!e & g)) + W(K[i]) + w[i];
            let t2 = s0 + ((a & b) ^ (a & c) ^ (b & c));
            [a, b, c, d, e, f, g, h] = [t1 + t2, a, b, c, d + t1, e, f, g];
        }
        for (word, value) in state.iter_mut().zip([a, b, c, d, e, f, g, h]) {
            *word += value;
        }
    }
    std::array::from_fn(|i| state[i / 4].0.to_be_bytes()[i % 4])
}
