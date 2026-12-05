use bigcurve::curves::secp384r1::{Secp384r1_Fq, Secp384r1_Fr};
use bignum::BigNum;
use ecdsa::ecdsa::verify_secp384r1_ecdsa;

pub struct Key {
    pub x: [u8; 48],
    pub y: [u8; 48],
}

// Verifies an ES384 signature over data[0..len].
// Callers must pass data already zero-padded for indices >= len (asserted here
// for untrusted witnesses via verify_witness, or guaranteed by construction for
// locally sliced TBS buffers via verify_zeroed).
pub fn verify_zeroed<let N: u32>(key: Key, data: [u8; N], len: u32, r: [u8; 48], s: [u8; 48]) {
    assert((len > 0) & (len <= N));
    let digest = sha512::sha384::sha384_var(BoundedVec::from_parts(data, len));
    let scalar = Secp384r1_Fr::from_be_bytes(s);
    let opposite = -scalar;
    let low_s = if scalar < opposite { scalar } else { opposite };
    assert(verify_secp384r1_ecdsa(
        Secp384r1_Fq::from_be_bytes(key.x),
        Secp384r1_Fq::from_be_bytes(key.y),
        digest,
        (Secp384r1_Fr::from_be_bytes(r), low_s),
    ));
}

pub fn verify_witness_min<let N: u32, let MIN: u32>(
    key: Key,
    data: [u8; N],
    len: u32,
    r: [u8; 48],
    s: [u8; 48],
) {
    assert((len > 0) & (len >= MIN) & (len <= N));
    // sha384_var copies the full backing array into its padded buffer.
    for i in MIN..N {
        if i >= len {
            assert_eq(data[i], 0);
        }
    }
    verify_zeroed(key, data, len, r, s);
}

pub fn verify_witness<let N: u32>(key: Key, data: [u8; N], len: u32, r: [u8; 48], s: [u8; 48]) {
    verify_witness_min::<N, 0>(key, data, len, r, s);
}
