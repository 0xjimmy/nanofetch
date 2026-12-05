use crate::bytes::{Certificate, Cursor, limbs};

// One v2 hardware profile. Match the map keys, types, lengths and end marker
// in order. A duplicate, omitted or trailing field cannot satisfy this layout.
pub fn read<let N: u32>(msg: [u8; N], len: u32, statement: [Field; 14]) -> [Certificate; 5] {
    assert(len <= N);
    let mut doc = Cursor { data: msg, pos: 0, end: len };
    doc.expect([0x84, 0x6a]);
    doc.expect("Signature1".as_bytes());
    doc.expect([0x44, 0xa1, 0x01, 0x38, 0x22, 0x40, 0x59]);
    let hi = doc.byte() as u32;
    let size = hi * 256 + doc.byte() as u32;
    assert_eq(doc.pos + size, len);
    doc.expect([0xbf, 0x69]);
    doc.expect("module_id".as_bytes());
    doc.expect([0x78, 39]);
    let _module = doc.take::<39>();
    doc.expect([0x66]);
    doc.expect("digest".as_bytes());
    doc.expect([0x66]);
    doc.expect("SHA384".as_bytes());
    doc.expect([0x69]);
    doc.expect("timestamp".as_bytes());
    doc.expect([0x1b]);
    let time = doc.take::<8>();
    let mut ms: u64 = 0;
    for i in 0..8 {
        ms = ms * 256 + time[i] as u64;
    }
    assert((ms > 0) & (ms <= 0x7fffffffffffffff));
    assert_eq(statement[11], ms as Field);
    doc.expect([0x64]);
    doc.expect("pcrs".as_bytes());
    doc.expect([0xb0]);
    for i in 0..16 {
        doc.expect([i as u8, 0x58, 48]);
        let pcr = doc.take::<48>();
        if i < 3 {
            assert(pcr != [0; 48]);
            let chunks = limbs(pcr);
            for j in 0..3 {
                assert_eq(statement[2 + i * 3 + j], chunks[j]);
            }
        }
    }
    doc.expect([0x6b]);
    doc.expect("certificate".as_bytes());
    let leaf = doc.certificate();
    doc.expect([0x68]);
    doc.expect("cabundle".as_bytes());
    doc.expect([0x84]);
    let root = doc.certificate();
    let region = doc.certificate();
    let zone = doc.certificate();
    let instance = doc.certificate();
    doc.expect([0x6a]);
    doc.expect("public_key".as_bytes());
    doc.expect([0xf6, 0x69]);
    doc.expect("user_data".as_bytes());
    doc.expect([0x58, 32]);
    let digest = limbs(doc.take::<32>());
    assert_eq(statement[0], digest[0]);
    assert_eq(statement[1], digest[1]);
    doc.expect([0x65]);
    doc.expect("nonce".as_bytes());
    doc.expect([0x58, 32]);
    let _nonce = doc.take::<32>();
    doc.expect([0xff]);
    assert_eq(doc.pos, len);
    [root, region, zone, instance, leaf]
}
