mod bytes;
mod document;
mod der;
mod es384;
mod root;

fn main(
    signed_message: [u8; 4608],
    length: u32,
    r: [u8; 48],
    s: [u8; 48],
    public_inputs: pub [Field; 14],
) {
    let certs = document::read(signed_message, length, public_inputs);
    let mut issuer = root::root(certs[0]);
    for i in 0..4 {
        issuer = der::child(certs[i + 1], issuer, i);
    }
    assert_eq(public_inputs[12], issuer.valid_from as Field);
    assert_eq(public_inputs[13], issuer.valid_until as Field);
    let observed = public_inputs[11] as u64;
    assert((issuer.valid_from <= observed) & (observed <= issuer.valid_until));
    es384::verify(issuer.key, signed_message, length, r, s);
}
