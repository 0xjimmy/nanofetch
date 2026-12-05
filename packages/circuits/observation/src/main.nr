mod document;
mod payload;

use nitro_common::bytes::limbs;
use nitro_common::es384::{Key, verify_witness_min};
use nitro_common::hashes::{leaf_binding_hash, MAX_PAYLOAD_BYTES};

// 4591 + 1-byte 0x80 + 16-byte SHA-384 length = 4608 = 36 * 128 bytes (36 blocks).
// Leaves +106 bytes of headroom above real AWS Nitro Sig_structure (~4485 bytes)
// while keeping nitro_observation strictly below UltraHonk's 2^20 gate threshold.
pub global SIGNED_MESSAGE_MAX: u32 = 4591;

// Proves a single Nitro v2 observation signed by an enclave leaf P-384 key.
// Pairs with a cached nitro_chain proof via leafBindingHash.
// All config (PCR0..2, Nitro root hash, HTTPS CA bundle hash, feed policy hash,
// request hash, protocol version) is private and compressed into policyHash.
//
// Public inputs (7 fields):
//   [0..2] policyHash       (Hi, Lo 128-bit limbs)
//   [2..4] resultHash       (Hi, Lo 128-bit limbs)
//   [4..6] leafBindingHash  (Hi, Lo 128-bit limbs)
//   [6]    observedAtMs     (u64)
fn main(
    signed_message: [u8; SIGNED_MESSAGE_MAX],
    signed_message_len: u32,
    r: [u8; 48],
    s: [u8; 48],
    leaf_key_x: [u8; 48],
    leaf_key_y: [u8; 48],
    root_hash: [u8; 32],
    canonical_payload: [u8; MAX_PAYLOAD_BYTES],
    payload_len: u32,
    public_inputs: pub [Field; 7],
) {
    let doc = document::read(signed_message, signed_message_len);
    let leaf_key = Key { x: leaf_key_x, y: leaf_key_y };
    // Every valid Nitro attestation (16x48B PCRs + 5x>=256B certs + CBOR framing) is >= 2048 bytes.
    verify_witness_min::<SIGNED_MESSAGE_MAX, 2048>(
        leaf_key,
        signed_message,
        signed_message_len,
        r,
        s,
    );

    let (policy_hash, result_hash) = payload::verify_and_hash(
        canonical_payload,
        payload_len,
        doc.user_data,
        doc.observed_at_be,
        doc.observed_at_ms,
        root_hash,
        doc.pcr0,
        doc.pcr1,
        doc.pcr2,
    );

    let policy_limbs = limbs(policy_hash);
    let result_limbs = limbs(result_hash);
    let binding_limbs = limbs(leaf_binding_hash(root_hash, leaf_key));

    assert_eq(public_inputs[0], policy_limbs[0]);
    assert_eq(public_inputs[1], policy_limbs[1]);
    assert_eq(public_inputs[2], result_limbs[0]);
    assert_eq(public_inputs[3], result_limbs[1]);
    assert_eq(public_inputs[4], binding_limbs[0]);
    assert_eq(public_inputs[5], binding_limbs[1]);
    assert_eq(public_inputs[6], doc.observed_at_ms as Field);
}
