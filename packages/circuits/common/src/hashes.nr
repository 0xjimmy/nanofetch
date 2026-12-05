use crate::es384::Key;

pub global MAX_PAYLOAD_BYTES: u32 = 384;
pub global PAYLOAD_HEADER_BYTES: u32 = 181;
pub global MAX_RESULT_BYTES: u32 = 203; // 384 - 181

// Binds an intermediate X.509 CA certificate state in a verifiable chain of
// 1-signature nitro_chain link proofs:
// SHA256("nanofetch:nitro-cert:v2" || root_hash(32) || key.x(48) || key.y(48) ||
//        subject[0..192] || valid_from_be(8) || valid_until_be(8) || max_remaining_cas(1))
// Note: subject[191] stores the exact DER subject length (< 192).
pub fn cert_state_hash(
    root_hash: [u8; 32],
    key: Key,
    subject: [u8; 192],
    valid_from: u64,
    valid_until: u64,
    max_remaining_cas: u8,
) -> [u8; 32] {
    let tag = "nanofetch:nitro-cert:v2".as_bytes();
    let mut preimage = [0; 360]; // 23 + 32 + 48 + 48 + 192 + 8 + 8 + 1
    for i in 0..23 {
        preimage[i] = tag[i];
    }
    for i in 0..32 {
        preimage[23 + i] = root_hash[i];
    }
    for i in 0..48 {
        preimage[55 + i] = key.x[i];
        preimage[103 + i] = key.y[i];
    }
    for i in 0..192 {
        preimage[151 + i] = subject[i];
    }
    let from_be: [u8; 8] = (valid_from as Field).to_be_bytes();
    let until_be: [u8; 8] = (valid_until as Field).to_be_bytes();
    for i in 0..8 {
        preimage[343 + i] = from_be[i];
        preimage[351 + i] = until_be[i];
    }
    preimage[359] = max_remaining_cas;
    sha256::digest(preimage)
}

// Binds a Nitro leaf P-384 public key to the root certificate DER digest that certified it.
// SHA256("nanofetch:nitro-leaf:v2" || root_hash || key.x || key.y)
pub fn leaf_binding_hash(root_hash: [u8; 32], key: Key) -> [u8; 32] {
    let tag = "nanofetch:nitro-leaf:v2".as_bytes();
    let mut preimage = [0; 151];
    for i in 0..23 {
        preimage[i] = tag[i];
    }
    for i in 0..32 {
        preimage[23 + i] = root_hash[i];
    }
    for i in 0..48 {
        preimage[55 + i] = key.x[i];
        preimage[103 + i] = key.y[i];
    }
    sha256::digest(preimage)
}

// Single pinned policy commitment covering protocol version, Nitro hardware root,
// enclave measurements (PCR0..2), arbitrary HTTPS CA bundle, feed policy, and wire request.
// SHA256("nanofetch:policy:v2" || version || root_hash || pcr0 || pcr1 || pcr2 || ca_hash || feed_policy_hash || request_hash)
pub fn unified_policy_hash(
    version: [u8; 2],
    root_hash: [u8; 32],
    pcr0: [u8; 48],
    pcr1: [u8; 48],
    pcr2: [u8; 48],
    ca_bundle_hash: [u8; 32],
    feed_policy_hash: [u8; 32],
    request_hash: [u8; 32],
) -> [u8; 32] {
    let tag = "nanofetch:policy:v2".as_bytes();
    let mut preimage = [0; 293];
    for i in 0..19 {
        preimage[i] = tag[i];
    }
    preimage[19] = version[0];
    preimage[20] = version[1];
    for i in 0..32 {
        preimage[21 + i] = root_hash[i];
    }
    for i in 0..48 {
        preimage[53 + i] = pcr0[i];
        preimage[101 + i] = pcr1[i];
        preimage[149 + i] = pcr2[i];
    }
    for i in 0..32 {
        preimage[197 + i] = ca_bundle_hash[i];
        preimage[229 + i] = feed_policy_hash[i];
        preimage[261 + i] = request_hash[i];
    }
    sha256::digest(preimage)
}

// Matches protocol.ObservationDigest: SHA256("nanofetch:observe:v2" || canonical_payload[0..payload_len])
pub fn observation_digest(canonical_payload: [u8; MAX_PAYLOAD_BYTES], payload_len: u32) -> [u8; 32] {
    assert((payload_len >= PAYLOAD_HEADER_BYTES) & (payload_len <= MAX_PAYLOAD_BYTES));
    let tag = "nanofetch:observe:v2".as_bytes();
    let mut preimage = [0; 404]; // 20 + 384
    for i in 0..20 {
        preimage[i] = tag[i];
    }
    for i in 0..MAX_PAYLOAD_BYTES {
        preimage[20 + i] = canonical_payload[i];
    }
    sha256::sha256_var(preimage, 20 + payload_len)
}

// Commits to the consumer-facing observation payload:
// SHA256("nanofetch:result:v2" || observed_at_ms(8) || has_source_time(1) || source_timestamp_ms(8) || challenge(32) || result_len(2) || packed_result)
pub fn result_hash(
    observed_at_be: [u8; 8],
    has_source_time: u8,
    source_timestamp_be: [u8; 8],
    challenge: [u8; 32],
    result_len_be: [u8; 2],
    packed_result: [u8; MAX_RESULT_BYTES],
    result_len: u32,
) -> [u8; 32] {
    assert(result_len <= MAX_RESULT_BYTES);
    let tag = "nanofetch:result:v2".as_bytes();
    let mut preimage = [0; 273]; // 19 + 8 + 1 + 8 + 32 + 2 + 203
    for i in 0..19 {
        preimage[i] = tag[i];
    }
    for i in 0..8 {
        preimage[19 + i] = observed_at_be[i];
    }
    preimage[27] = has_source_time;
    for i in 0..8 {
        preimage[28 + i] = source_timestamp_be[i];
    }
    for i in 0..32 {
        preimage[36 + i] = challenge[i];
    }
    preimage[68] = result_len_be[0];
    preimage[69] = result_len_be[1];
    for i in 0..MAX_RESULT_BYTES {
        preimage[70 + i] = packed_result[i];
    }
    sha256::sha256_var(preimage, 70 + result_len)
}

#[test]
fn test_leaf_binding_hash_deterministic() {
    let root = [1; 32];
    let key = Key { x: [2; 48], y: [3; 48] };
    let h1 = leaf_binding_hash(root, key);
    let mut root2 = root;
    root2[0] = 9;
    let h2 = leaf_binding_hash(root2, key);
    assert(h1 != h2);
}

#[test]
fn test_unified_policy_hash_sensitivity() {
    let base = unified_policy_hash(
        [0, 2],
        [1; 32],
        [2; 48],
        [3; 48],
        [4; 48],
        [5; 32],
        [6; 32],
        [7; 32],
    );
    let diff_ca = unified_policy_hash(
        [0, 2],
        [1; 32],
        [2; 48],
        [3; 48],
        [4; 48],
        [9; 32],
        [6; 32],
        [7; 32],
    );
    let diff_root = unified_policy_hash(
        [0, 2],
        [9; 32],
        [2; 48],
        [3; 48],
        [4; 48],
        [5; 32],
        [6; 32],
        [7; 32],
    );
    assert(base != diff_ca);
    assert(base != diff_root);
}
