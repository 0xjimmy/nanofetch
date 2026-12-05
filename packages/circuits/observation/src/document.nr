use nitro_common::bytes::{Cursor, u64_be};

pub struct AttestationFields {
    pub observed_at_be: [u8; 8],
    pub observed_at_ms: u64,
    pub pcr0: [u8; 48],
    pub pcr1: [u8; 48],
    pub pcr2: [u8; 48],
    pub user_data: [u8; 32],
}

fn skip_cert<let N: u32>(doc: &mut Cursor<N>) {
    assert_eq(doc.byte(), 0x59);
    let hi = doc.byte() as u32;
    let len = hi * 256 + doc.byte() as u32;
    assert((len >= 256) & (len <= 1024));
    assert(doc.pos + len <= doc.end);
    doc.pos += len;
}

// Parses the hardware Nitro COSE_Sign1 Sig_structure without copying certificates.
// Strict field order prevents duplicate, omitted, or trailing CBOR map keys.
pub fn read<let N: u32>(msg: [u8; N], len: u32) -> AttestationFields {
    assert(len <= N);
    let mut doc = Cursor { data: msg, pos: 0, end: len };
    doc.expect([0x84, 0x6a]);
    doc.expect("Signature1".as_bytes());
    doc.expect([0x44, 0xa1, 0x01, 0x38, 0x22, 0x40, 0x59]);
    let hi = doc.byte() as u32;
    let size = hi * 256 + doc.byte() as u32;
    assert_eq(doc.pos + size, len);

    // Indefinite-length CBOR map emitted by AWS Nitro NSM
    doc.expect([0xbf, 0x69]);
    doc.expect("module_id".as_bytes());
    // Accept any canonical CBOR text string of length 1..=128
    let mod_hdr = doc.byte();
    let mod_len: u32 = if mod_hdr == 0x78 {
        let n = doc.byte() as u32;
        assert((n >= 24) & (n <= 128));
        n
    } else {
        assert((mod_hdr >= 0x61) & (mod_hdr <= 0x77));
        (mod_hdr - 0x60) as u32
    };
    assert(doc.pos + mod_len <= doc.end);
    doc.pos += mod_len;

    doc.expect([0x66]);
    doc.expect("digest".as_bytes());
    doc.expect([0x66]);
    doc.expect("SHA384".as_bytes());

    doc.expect([0x69]);
    doc.expect("timestamp".as_bytes());
    doc.expect([0x1b]);
    let observed_at_be = doc.take::<8>();
    let observed_at_ms = u64_be(observed_at_be);
    assert((observed_at_ms > 0) & (observed_at_ms <= 0x7fffffffffffffff));

    doc.expect([0x64]);
    doc.expect("pcrs".as_bytes());
    doc.expect([0xb0]);
    let mut pcr0 = [0; 48];
    let mut pcr1 = [0; 48];
    let mut pcr2 = [0; 48];
    for i in 0..16 {
        doc.expect([i as u8, 0x58, 48]);
        if i == 0 {
            pcr0 = doc.take::<48>();
            assert(pcr0 != [0; 48]);
        } else if i == 1 {
            pcr1 = doc.take::<48>();
            assert(pcr1 != [0; 48]);
        } else if i == 2 {
            pcr2 = doc.take::<48>();
            assert(pcr2 != [0; 48]);
        } else {
            assert(doc.pos + 48 <= doc.end);
            doc.pos += 48;
        }
    }

    // Certificates are validated by nitro_chain and bound via leafBindingHash.
    doc.expect([0x6b]);
    doc.expect("certificate".as_bytes());
    skip_cert(&mut doc);

    doc.expect([0x68]);
    doc.expect("cabundle".as_bytes());
    doc.expect([0x84]);
    for _ in 0..4 {
        skip_cert(&mut doc);
    }

    doc.expect([0x6a]);
    doc.expect("public_key".as_bytes());
    doc.expect([0xf6, 0x69]);
    doc.expect("user_data".as_bytes());
    doc.expect([0x58, 32]);
    let user_data = doc.take::<32>();

    doc.expect([0x65]);
    doc.expect("nonce".as_bytes());
    doc.expect([0x58, 32]);
    assert(doc.pos + 32 <= doc.end);
    doc.pos += 32;

    doc.expect([0xff]);
    assert_eq(doc.pos, len);

    AttestationFields { observed_at_be, observed_at_ms, pcr0, pcr1, pcr2, user_data }
}
