use nitro_common::bytes::u64_be;
use nitro_common::hashes::{
    MAX_PAYLOAD_BYTES, MAX_RESULT_BYTES, observation_digest, PAYLOAD_HEADER_BYTES, result_hash,
    unified_policy_hash,
};

// Verifies the v2 canonical payload matches Nitro's signed user_data and returns
// (unifiedPolicyHash, resultHash).
pub fn verify_and_hash(
    canonical_payload: [u8; MAX_PAYLOAD_BYTES],
    payload_len: u32,
    expected_user_data: [u8; 32],
    observed_at_be: [u8; 8],
    observed_at_ms: u64,
    root_hash: [u8; 32],
    pcr0: [u8; 48],
    pcr1: [u8; 48],
    pcr2: [u8; 48],
) -> ([u8; 32], [u8; 32]) {
    assert((payload_len >= PAYLOAD_HEADER_BYTES) & (payload_len <= MAX_PAYLOAD_BYTES));
    assert_eq(observation_digest(canonical_payload, payload_len), expected_user_data);

    // Header layout (181 bytes):
    //   [0..2]     version == 2
    //   [2..34]    feedId
    //   [34..66]   feedPolicyHash
    //   [66..98]   requestHash
    //   [98..130]  caBundleHash
    //   [130..138] startedAtMs
    //   [138]      hasSourceTime (0 or 1)
    //   [139..147] sourceTimestampMs
    //   [147..179] challenge
    //   [179..181] resultLen
    let version = [canonical_payload[0], canonical_payload[1]];
    assert_eq(version, [0, 2]);

    let mut feed_policy_hash = [0; 32];
    let mut request_hash = [0; 32];
    let mut ca_bundle_hash = [0; 32];
    for i in 0..32 {
        feed_policy_hash[i] = canonical_payload[34 + i];
        request_hash[i] = canonical_payload[66 + i];
        ca_bundle_hash[i] = canonical_payload[98 + i];
    }

    let mut started_be = [0; 8];
    let mut source_be = [0; 8];
    for i in 0..8 {
        started_be[i] = canonical_payload[130 + i];
        source_be[i] = canonical_payload[139 + i];
    }
    let started_at_ms = u64_be(started_be);
    assert((started_at_ms > 0) & (started_at_ms <= observed_at_ms));

    let has_source_time = canonical_payload[138];
    assert(has_source_time <= 1);
    let source_ts = u64_be(source_be);
    if has_source_time == 0 {
        assert_eq(source_ts, 0);
    }

    let mut challenge = [0; 32];
    for i in 0..32 {
        challenge[i] = canonical_payload[147 + i];
    }

    let result_len_be = [canonical_payload[179], canonical_payload[180]];
    let result_len = (result_len_be[0] as u32) * 256 + (result_len_be[1] as u32);
    assert_eq(PAYLOAD_HEADER_BYTES + result_len, payload_len);

    // sha256_var ignores bytes at index >= 70 + result_len.
    let mut packed_result = [0; MAX_RESULT_BYTES];
    for i in 0..MAX_RESULT_BYTES {
        packed_result[i] = canonical_payload[PAYLOAD_HEADER_BYTES + i];
    }

    let p_hash = unified_policy_hash(
        version,
        root_hash,
        pcr0,
        pcr1,
        pcr2,
        ca_bundle_hash,
        feed_policy_hash,
        request_hash,
    );
    let r_hash = result_hash(
        observed_at_be,
        has_source_time,
        source_be,
        challenge,
        result_len_be,
        packed_result,
        result_len,
    );
    (p_hash, r_hash)
}

#[test]
fn test_payload_verify_and_hash_valid() {
    let mut raw = [0; MAX_PAYLOAD_BYTES];
    raw[0] = 0;
    raw[1] = 2;
    raw[137] = 100; // startedAtMs = 100
    raw[138] = 0;
    raw[180] = 2; // resultLen = 2
    raw[181] = 0xab;
    raw[182] = 0xcd;
    let len = PAYLOAD_HEADER_BYTES + 2;
    let expected = observation_digest(raw, len);
    let obs_be = [0, 0, 0, 0, 0, 0, 0, 200];
    let (p_hash, r_hash) =
        verify_and_hash(raw, len, expected, obs_be, 200, [1; 32], [2; 48], [3; 48], [4; 48]);
    assert(p_hash != [0; 32]);
    assert(r_hash != [0; 32]);
}

#[test(should_fail)]
fn test_payload_rejects_mismatched_user_data() {
    let mut raw = [0; MAX_PAYLOAD_BYTES];
    raw[1] = 2;
    raw[137] = 100;
    let len = PAYLOAD_HEADER_BYTES;
    let mut expected = observation_digest(raw, len);
    expected[0] ^= 1;
    let _ = verify_and_hash(
        raw,
        len,
        expected,
        [0, 0, 0, 0, 0, 0, 0, 200],
        200,
        [1; 32],
        [2; 48],
        [3; 48],
        [4; 48],
    );
}

#[test(should_fail)]
fn test_payload_rejects_started_after_observed() {
    let mut raw = [0; MAX_PAYLOAD_BYTES];
    raw[1] = 2;
    raw[137] = 250; // startedAtMs = 250 > observed = 200
    let len = PAYLOAD_HEADER_BYTES;
    let expected = observation_digest(raw, len);
    let _ = verify_and_hash(
        raw,
        len,
        expected,
        [0, 0, 0, 0, 0, 0, 0, 200],
        200,
        [1; 32],
        [2; 48],
        [3; 48],
        [4; 48],
    );
}

#[test(should_fail)]
fn test_payload_rejects_nonzero_source_when_flag_zero() {
    let mut raw = [0; MAX_PAYLOAD_BYTES];
    raw[1] = 2;
    raw[137] = 100;
    raw[138] = 0;
    raw[146] = 1; // nonzero sourceTimestampMs while hasSourceTime == 0
    let len = PAYLOAD_HEADER_BYTES;
    let expected = observation_digest(raw, len);
    let _ = verify_and_hash(
        raw,
        len,
        expected,
        [0, 0, 0, 0, 0, 0, 0, 200],
        200,
        [1; 32],
        [2; 48],
        [3; 48],
        [4; 48],
    );
}
