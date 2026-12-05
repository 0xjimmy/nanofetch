use bigcurve::curves::secp384r1::{Secp384r1_Fq, Secp384r1_Fr};
use bignum::BigNum;
use ecdsa::ecdsa::verify_secp384r1_ecdsa;

pub struct Key {
    pub x: [u8; 48],
    pub y: [u8; 48],
}

pub fn verify<let N: u32>(key: Key, data: [u8; N], len: u32, r: [u8; 48], s: [u8; 48]) {
    assert((len > 0) & (len <= N));
    // The hash library copies all storage into the padded message.
    let mut clean = [0; N];
    for i in 0..N {
        if i < len {
            clean[i] = data[i];
        }
    }
    let digest = sha512::sha384::sha384_var(BoundedVec::from_parts(clean, len));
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
