mod der;

use nitro_common::bytes::{Certificate, limbs};
use nitro_common::es384::Key;
use nitro_common::hashes::{cert_state_hash, leaf_binding_hash};

// Verifies one X.509 P-384 certificate link (issuer -> child) in a Nitro chain.
// Chaining N links proves any chain depth (e.g. 4 links for AWS Nitro's 5-cert
// hierarchy) while keeping compile/prover RAM < 1.5 GiB and allowing external
// per-link caching (20d regional / 6d zonal / 24h instance / 3h leaf).
//
// Public inputs (7 fields):
//   [0..2] inStateHash   (certStateHash of issuer; anchored to trusted root on link 0)
//   [2..4] outStateHash  (certStateHash of child when isLeaf==0, or leafBindingHash when isLeaf==1)
//   [4]    isLeaf        (0 for intermediate CA link, 1 for final leaf link)
//   [5]    validFromMs   (0 when isLeaf==0; intersected chain notBefore ms when isLeaf==1)
//   [6]    validUntilMs  (0 when isLeaf==0; intersected chain notAfter ms when isLeaf==1)
fn main(
    root_hash: [u8; 32],
    issuer_key_x: [u8; 48],
    issuer_key_y: [u8; 48],
    issuer_name: [u8; 192],
    issuer_valid_from: u64,
    issuer_valid_until: u64,
    issuer_max_remaining_cas: u8,
    cert_der: [u8; 1024],
    cert_len: u32,
    is_leaf: bool,
    public_inputs: pub [Field; 7],
) {
    assert(issuer_valid_from <= issuer_valid_until);
    let issuer = der::Issuer {
        key: Key { x: issuer_key_x, y: issuer_key_y },
        name: issuer_name,
        valid_from: issuer_valid_from,
        valid_until: issuer_valid_until,
        max_remaining_cas: issuer_max_remaining_cas,
    };
    let in_state = limbs(cert_state_hash(
        root_hash,
        issuer.key,
        issuer.name,
        issuer.valid_from,
        issuer.valid_until,
        issuer.max_remaining_cas,
    ));
    let child = der::verify_link(Certificate { der: cert_der, len: cert_len }, issuer, is_leaf);
    assert(child.valid_from <= child.valid_until);

    let out_bytes = if is_leaf {
        leaf_binding_hash(root_hash, child.key)
    } else {
        cert_state_hash(
            root_hash,
            child.key,
            child.name,
            child.valid_from,
            child.valid_until,
            child.max_remaining_cas,
        )
    };
    let out_state = limbs(out_bytes);

    assert_eq(public_inputs[0], in_state[0]);
    assert_eq(public_inputs[1], in_state[1]);
    assert_eq(public_inputs[2], out_state[0]);
    assert_eq(public_inputs[3], out_state[1]);
    assert_eq(public_inputs[4], if is_leaf { 1 } else { 0 });
    assert_eq(public_inputs[5], if is_leaf { child.valid_from as Field } else { 0 });
    assert_eq(public_inputs[6], if is_leaf { child.valid_until as Field } else { 0 });
}
