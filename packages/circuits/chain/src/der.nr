use nitro_common::bytes::{Certificate, Cursor};
use nitro_common::es384::{Key, verify_zeroed};

pub global TBS_MAX: u32 = 896;
pub global PATHLEN_UNLIMITED: u8 = 255;

pub struct Issuer {
    pub key: Key,
    pub name: [u8; 192],
    pub valid_from: u64,
    pub valid_until: u64,
    pub max_remaining_cas: u8,
}

fn peek_at(data: [u8; 1024], pos: u32, end: u32) -> u8 {
    let idx = if pos < end { pos } else { 0 };
    data[idx]
}

// Returns the exclusive end of one DER TLV value (up to 1024 bytes).
// Rejects indefinite and non-minimal DER lengths.
fn header(c: &mut Cursor<1024>, tag: u8) -> u32 {
    assert_eq(c.byte(), tag);
    let first = c.byte();
    let len: u32 = if first == 0x82 {
        let high = c.byte() as u32;
        assert(high > 0);
        high * 256 + c.byte() as u32
    } else if first == 0x81 {
        let size = c.byte();
        assert(size >= 128);
        size as u32
    } else {
        assert(first < 128);
        first as u32
    };
    let end = c.pos + len;
    assert(end <= c.end);
    end
}

fn name(c: &mut Cursor<1024>) -> [u8; 192] {
    // Match issuer and subject DER bytes exactly, storing length in byte 191.
    let end = header(c, 0x30);
    let len = end - c.pos;
    assert((len > 0) & (len < 192));
    let mut out = c.padded::<192>(len);
    out[191] = len as u8;
    out
}

fn scalar(c: &mut Cursor<1024>) -> [u8; 48] {
    let end = header(c, 2);
    let len = end - c.pos;
    assert((len > 0) & (len <= 49));
    let first = peek_at(c.data, c.pos, c.end);
    assert(first < 128);
    if first == 0 {
        assert(len > 1);
        c.pos += 1;
        assert(peek_at(c.data, c.pos, c.end) >= 128);
    }
    let size = end - c.pos;
    assert(size <= 48);
    let mut value = [0; 48];
    for i in 0..48 {
        if i >= 48 - size {
            value[i] = c.byte();
        }
    }
    value
}

fn digits(c: &mut Cursor<1024>) -> u64 {
    let a = c.byte();
    let b = c.byte();
    assert((a >= 48) & (a <= 57) & (b >= 48) & (b <= 57));
    (a - 48) as u64 * 10 + (b - 48) as u64
}

fn utc_ms(c: &mut Cursor<1024>) -> u64 {
    c.expect([0x17, 13]);
    let year = digits(c);
    assert(year < 50); // Years 2000..2049 (RFC 5280 UTCTime range).
    let month = digits(c);
    let day = digits(c);
    let hour = digits(c);
    let minute = digits(c);
    let second = digits(c);
    c.expect([0x5a]);
    let leap = year % 4 == 0;
    let days = [31_u64, if leap { 29 } else { 28 }, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    assert((month > 0) & (month <= 12));
    assert((day > 0) & (day <= days[(month - 1) as u32]));
    assert((hour < 24) & (minute < 60) & (second < 60));
    let mut total_days = 10957 + year * 365 + (year + 3) / 4 + day - 1;
    for i in 0..12 {
        if i + 1 < month as u32 {
            total_days += days[i];
        }
    }
    (((total_days * 24 + hour) * 60 + minute) * 60 + second) * 1000
}

fn signature_algorithm(c: &mut Cursor<1024>) {
    // ecdsa-with-SHA384 (1.2.840.10045.4.3.3)
    c.expect([0x30, 0x0a, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x03]);
}

fn parse_serial(c: &mut Cursor<1024>) {
    let serial_end = header(c, 2);
    let serial_len = serial_end - c.pos;
    assert((serial_len > 0) & (serial_len <= 21));
    let first = c.byte();
    assert((serial_len <= 20) | (first == 0));
    assert(first < 128);
    if first == 0 {
        assert((serial_len > 1) & (peek_at(c.data, c.pos, c.end) >= 128));
    }
    c.pos = serial_end;
}

// Fail-closed X.509 v3 extension parser accepting any order of supported extensions.
// Returns the child certificate's own pathLenConstraint (255 if omitted / leaf).
fn extensions(c: &mut Cursor<1024>, is_leaf: bool) -> u8 {
    let wrapper = header(c, 0xa3);
    let end = header(c, 0x30);
    assert_eq(wrapper, end);

    let mut saw_bc = false;
    let mut saw_ku = false;
    let mut child_pathlen: u8 = PATHLEN_UNLIMITED;

    for _ in 0..6 {
        if c.pos < end {
            let ext_end = header(c, 0x30);
            c.expect([0x06, 3, 0x55, 0x1d]);
            let oid = c.byte();
            let critical = if peek_at(c.data, c.pos, ext_end) == 1 {
                c.expect([1, 1, 0xff]);
                true
            } else {
                false
            };
            let val_end = header(c, 4);
            assert_eq(val_end, ext_end);

            if oid == 19 {
                assert(!saw_bc);
                saw_bc = true;
                assert(critical);
                let bc_end = header(c, 0x30);
                assert_eq(bc_end, val_end);
                if is_leaf {
                    // CA:FALSE (default FALSE omitted in DER)
                    assert_eq(c.pos, bc_end);
                } else {
                    // CA:TRUE
                    c.expect([1, 1, 0xff]);
                    if c.pos < bc_end {
                        let pl_end = header(c, 2);
                        assert_eq(pl_end - c.pos, 1);
                        let pathlen = c.byte();
                        assert(pathlen < 128);
                        child_pathlen = pathlen;
                    }
                    assert_eq(c.pos, bc_end);
                }
            } else if oid == 15 {
                assert(!saw_ku);
                saw_ku = true;
                let ku_end = header(c, 3);
                assert_eq(ku_end, val_end);
                assert_eq(ku_end - c.pos, 2);
                let unused = c.byte();
                let bits = c.byte();
                assert(unused <= 7);
                if is_leaf {
                    // digitalSignature = bit 0 (0x80)
                    assert((bits & 0x80) != 0);
                } else {
                    // CA certificates require critical KeyUsage with keyCertSign (bit 5 = 0x04)
                    assert(critical);
                    assert((bits & 0x04) != 0);
                }
            } else {
                // Noncritical metadata only (SKI=14, AKI=35, CRLDP=31)
                assert(!critical);
                assert((oid == 14) | (oid == 35) | (oid == 31));
                c.pos = val_end;
            }
            assert_eq(c.pos, ext_end);
        }
    }
    assert_eq(c.pos, end);
    assert(saw_bc & saw_ku);
    child_pathlen
}

pub fn verify_link(cert: Certificate, issuer: Issuer, is_leaf: bool) -> Issuer {
    assert((cert.len >= 256) & (cert.len <= 1024));
    let mut c = Cursor { data: cert.der, pos: 0, end: cert.len };
    let envelope = header(&mut c, 0x30);
    assert_eq(envelope, cert.len);
    // Lengths in [256, 1024] always use a 4-byte outer DER SEQUENCE header (0x30 0x82 hi lo).
    assert_eq(c.pos, 4);
    let tbs_end = header(&mut c, 0x30);
    c.expect([0xa0, 3, 2, 1, 2]); // X.509 v3
    parse_serial(&mut c);
    signature_algorithm(&mut c);
    assert_eq(name(&mut c), issuer.name);
    let validity_end = header(&mut c, 0x30);
    let before = utc_ms(&mut c);
    let after = utc_ms(&mut c);
    assert_eq(c.pos, validity_end);
    assert(before <= after);
    let subject = name(&mut c);
    // SubjectPublicKeyInfo: id-ecPublicKey + secp384r1 uncompressed point (0x04 || x || y)
    c.expect([
        0x30, 0x76, 0x30, 0x10, 6, 7, 0x2a, 0x86, 0x48, 0xce, 0x3d, 2, 1, 6, 5, 0x2b, 0x81, 4, 0,
        0x22, 3, 0x62, 0, 4,
    ]);
    let key = Key { x: c.take::<48>(), y: c.take::<48>() };
    let child_pathlen = extensions(&mut c, is_leaf);
    assert_eq(c.pos, tbs_end);
    signature_algorithm(&mut c);
    let bit_end = header(&mut c, 3);
    c.expect([0]);
    let sig_end = header(&mut c, 0x30);
    let r = scalar(&mut c);
    let s = scalar(&mut c);
    assert_eq(c.pos, sig_end);
    assert_eq(sig_end, bit_end);
    assert_eq(bit_end, envelope);

    // Enforce RFC 5280 pathLenConstraint budget across intermediate CA links.
    let next_max_remaining: u8 = if is_leaf {
        0
    } else {
        assert(issuer.max_remaining_cas > 0);
        let budget = if (issuer.max_remaining_cas == PATHLEN_UNLIMITED) | (issuer.max_remaining_cas == 0) {
            PATHLEN_UNLIMITED
        } else {
            issuer.max_remaining_cas - 1
        };
        if child_pathlen < budget {
            child_pathlen
        } else {
            budget
        }
    };

    let size = tbs_end - 4;
    assert((size > 0) & (size <= TBS_MAX));
    // Static offset 4 avoids dynamic RAM indexing across the 1024-byte certificate buffer.
    let mut tbs = [0; TBS_MAX];
    for i in 0..TBS_MAX {
        if i < size {
            tbs[i] = cert.der[4 + i];
        }
    }
    verify_zeroed(issuer.key, tbs, size, r, s);
    Issuer {
        key,
        name: subject,
        valid_from: if before > issuer.valid_from {
            before
        } else {
            issuer.valid_from
        },
        valid_until: if after < issuer.valid_until {
            after
        } else {
            issuer.valid_until
        },
        max_remaining_cas: next_max_remaining,
    }
}

#[test]
fn test_utc_ms_root_g1_dates() {
    let mut data = [0; 1024];
    let d1 = [0x17, 13, 0x31, 0x39, 0x31, 0x30, 0x32, 0x38, 0x31, 0x33, 0x32, 0x38, 0x30, 0x35, 0x5a];
    let d2 = [0x17, 13, 0x34, 0x39, 0x31, 0x30, 0x32, 0x38, 0x31, 0x34, 0x32, 0x38, 0x30, 0x35, 0x5a];
    for i in 0..15 {
        data[i] = d1[i];
        data[15 + i] = d2[i];
    }
    let mut c = Cursor { data, pos: 0, end: 30 };
    assert_eq(utc_ms(&mut c), 1572269285000);
    assert_eq(utc_ms(&mut c), 2519044085000);
}

#[test]
fn test_utc_ms_leap_day() {
    let mut data = [0; 1024];
    let d = [0x17, 13, 0x32, 0x34, 0x30, 0x32, 0x32, 0x39, 0x30, 0x30, 0x30, 0x30, 0x30, 0x30, 0x5a];
    for i in 0..15 {
        data[i] = d[i];
    }
    let mut c = Cursor { data, pos: 0, end: 15 };
    assert_eq(utc_ms(&mut c), 1709164800000);
}

#[test(should_fail)]
fn test_utc_ms_rejects_non_leap_feb29() {
    let mut data = [0; 1024];
    let d = [0x17, 13, 0x32, 0x35, 0x30, 0x32, 0x32, 0x39, 0x30, 0x30, 0x30, 0x30, 0x30, 0x30, 0x5a];
    for i in 0..15 {
        data[i] = d[i];
    }
    let mut c = Cursor { data, pos: 0, end: 15 };
    let _ = utc_ms(&mut c);
}

#[test(should_fail)]
fn test_header_rejects_non_minimal_length() {
    let mut data = [0; 1024];
    data[0] = 0x30;
    data[1] = 0x81;
    data[2] = 0x7f;
    let mut c = Cursor { data, pos: 0, end: 200 };
    let _ = header(&mut c, 0x30);
}

#[test]
fn test_scalar_leading_zero_strip() {
    let mut data = [0; 1024];
    data[0] = 0x02;
    data[1] = 49;
    data[2] = 0x00;
    data[3] = 0x80;
    data[50] = 0x55;
    let mut c = Cursor { data, pos: 0, end: 51 };
    let s = scalar(&mut c);
    assert_eq(s[0], 0x80);
    assert_eq(s[47], 0x55);
}

#[test(should_fail)]
fn test_scalar_rejects_unnecessary_leading_zero() {
    let mut data = [0; 1024];
    data[0] = 0x02;
    data[1] = 49;
    data[2] = 0x00;
    data[3] = 0x7f;
    let mut c = Cursor { data, pos: 0, end: 51 };
    let _ = scalar(&mut c);
}
