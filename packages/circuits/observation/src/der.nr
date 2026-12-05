use crate::bytes::{Certificate, Cursor};
use crate::es384::{Key, verify};

pub struct Issuer {
    pub key: Key,
    pub name: [u8; 192],
    pub valid_from: u64,
    pub valid_until: u64,
}

impl<let N: u32> Cursor<N> {
    // Returns the exclusive end of one DER value. This profile has no values
    // over 1024 bytes. Reject indefinite and non-minimal lengths.
    fn header(&mut self, tag: u8) -> u32 {
        assert_eq(self.byte(), tag);
        let first = self.byte();
        let len: u32 = if first == 0x82 {
            let high = self.byte() as u32;
            assert(high > 0);
            high * 256 + self.byte() as u32
        } else if first == 0x81 {
            let size = self.byte();
            assert(size >= 128);
            size as u32
        } else {
            assert(first < 128);
            first as u32
        };
        let end = self.pos + len;
        assert(end <= self.end);
        end
    }

    fn name(&mut self) -> [u8; 192] {
        // Match issuer and subject exactly, including the encapsulated RDNs.
        let end = self.header(0x30);
        let len = end - self.pos;
        assert((len > 0) & (len < 192));
        let mut name = self.padded::<192>(len);
        // Keep the length so a trailing zero cannot alias a shorter name.
        name[191] = len as u8;
        name
    }

    fn scalar(&mut self) -> [u8; 48] {
        let end = self.header(2);
        let len = end - self.pos;
        assert((len > 0) & (len <= 49));
        let first = self.data[self.pos];
        assert(first < 128);
        if first == 0 {
            assert(len > 1);
            self.pos += 1;
            assert(self.data[self.pos] >= 128);
        }
        let size = end - self.pos;
        assert(size <= 48);
        let mut value = [0; 48];
        for i in 0..48 {
            if i >= 48 - size {
                value[i] = self.byte();
            }
        }
        value
    }

    fn digits(&mut self) -> u64 {
        let a = self.byte();
        let b = self.byte();
        assert((a >= 48) & (a <= 57) & (b >= 48) & (b <= 57));
        (a - 48) as u64 * 10 + (b - 48) as u64
    }

    fn utc_ms(&mut self) -> u64 {
        self.expect([0x17, 13]);
        let year = self.digits();
        assert(year < 50); // Nitro Root-G1 expires in 2049.
        let month = self.digits();
        let day = self.digits();
        let hour = self.digits();
        let minute = self.digits();
        let second = self.digits();
        self.expect([0x5a]);
        let leap = year % 4 == 0;
        let days = [31_u64, if leap { 29 } else { 28 }, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
        assert((month > 0) & (month <= 12) & (day > 0) & (day <= days[(month - 1) as u32]));
        assert((hour < 24) & (minute < 60) & (second < 60));
        let mut total_days = 10957 + year * 365 + (year + 3) / 4 + day - 1;
        for i in 0..12 {
            if i + 1 < month as u32 {
                total_days += days[i];
            }
        }
        (((total_days * 24 + hour) * 60 + minute) * 60 + second) * 1000
    }

    fn signature_algorithm(&mut self) {
        self.expect([0x30, 0x0a, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x03]);
    }

    fn extension<let K: u32>(&mut self, oid: u8, critical: bool, value: [u8; K]) {
        let end = self.header(0x30);
        self.expect([0x06, 3, 0x55, 0x1d, oid]);
        if critical {
            self.expect([1, 1, 0xff]);
        }
        let value_end = self.header(4);
        self.expect(value);
        assert_eq(self.pos, value_end);
        assert_eq(self.pos, end);
    }

    // These extensions are noncritical metadata. They cannot add signing rights.
    fn metadata(&mut self, oid: u8) {
        let end = self.header(0x30);
        self.expect([0x06, 3, 0x55, 0x1d, oid]);
        let value_end = self.header(4);
        assert_eq(value_end, end);
        self.pos = value_end;
    }

    fn extensions(&mut self, role: u32) {
        let wrapper = self.header(0xa3);
        let end = self.header(0x30);
        assert_eq(wrapper, end);
        if role == 3 {
            self.extension(19, true, [0x30, 0]);
            self.extension(15, false, [3, 2, 6, 0xc0]);
        } else {
            self.extension(19, true, [0x30, 6, 1, 1, 0xff, 2, 1, (2 - role) as u8]);
            if role == 2 {
                self.extension(15, true, [3, 2, 2, 4]);
                self.metadata(14);
                self.metadata(35);
            } else {
                self.metadata(35);
                self.metadata(14);
                self.extension(15, true, [3, 2, 1, 0x86]);
                self.metadata(31);
            }
        }
        assert_eq(self.pos, end);
    }
}

pub fn child(cert: Certificate, issuer: Issuer, role: u32) -> Issuer {
    let mut c = Cursor { data: cert.der, pos: 0, end: cert.len };
    let envelope = c.header(0x30);
    assert_eq(envelope, cert.len);
    let start = c.pos;
    let tbs_end = c.header(0x30);
    c.expect([0xa0, 3, 2, 1, 2]); // X.509 v3
    let serial_end = c.header(2);
    let serial_len = serial_end - c.pos;
    assert((serial_len > 0) & (serial_len <= 21));
    let first = c.byte();
    assert((serial_len <= 20) | (first == 0));
    assert(first < 128);
    if first == 0 {
        assert((serial_len > 1) & (c.data[c.pos] >= 128));
    }
    c.pos = serial_end;
    c.signature_algorithm();
    assert_eq(c.name(), issuer.name);
    let validity_end = c.header(0x30);
    let before = c.utc_ms();
    let after = c.utc_ms();
    assert_eq(c.pos, validity_end);
    assert(before <= after);
    let name = c.name();
    c.expect([
        0x30, 0x76, 0x30, 0x10, 6, 7, 0x2a, 0x86, 0x48, 0xce, 0x3d, 2, 1, 6, 5, 0x2b, 0x81, 4, 0,
        0x22, 3, 0x62, 0, 4,
    ]);
    let key = Key { x: c.take::<48>(), y: c.take::<48>() };
    c.extensions(role);
    assert_eq(c.pos, tbs_end);
    c.signature_algorithm();
    let bit_end = c.header(3);
    c.expect([0]);
    let sig_end = c.header(0x30);
    let r = c.scalar();
    let s = c.scalar();
    assert_eq(c.pos, sig_end);
    assert_eq(sig_end, bit_end);
    assert_eq(bit_end, envelope);
    let mut tbs = Cursor { data: cert.der, pos: start, end: tbs_end };
    let size = tbs_end - start;
    let bytes = tbs.padded::<768>(size);
    verify(issuer.key, bytes, size, r, s);
    Issuer {
        key,
        name,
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
    }
}
