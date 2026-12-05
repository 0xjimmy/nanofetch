use bigcurve::curves::secp384r1::{Secp384r1_Fq, Secp384r1_Fr};
use bignum::BigNum;
use ecdsa::ecdsa::verify_secp384r1_ecdsa;

// Qualify ES384 on the signed input of the archived Nitro document.
fn main(
    signed_message: [u8; 4485],
    digest: pub [u8; 48],
    x: pub [u8; 48],
    y: pub [u8; 48],
    r: [u8; 48],
    s: [u8; 48],
) {
    assert_eq(sha512::sha384::digest(signed_message), digest);
    let scalar = Secp384r1_Fr::from_be_bytes(s);
    let opposite = -scalar;
    let low_s = if scalar < opposite { scalar } else { opposite };
    assert(verify_secp384r1_ecdsa(
        Secp384r1_Fq::from_be_bytes(x),
        Secp384r1_Fq::from_be_bytes(y),
        digest,
        (Secp384r1_Fr::from_be_bytes(r), low_s),
    ));
}
