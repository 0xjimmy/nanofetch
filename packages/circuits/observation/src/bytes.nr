// All offsets refer to the original byte array. Each read advances the cursor.
pub struct Certificate {
    pub der: [u8; 1024],
    pub len: u32,
}

pub struct Cursor<let N: u32> {
    pub data: [u8; N],
    pub pos: u32,
    pub end: u32,
}

impl<let N: u32> Cursor<N> {
    pub fn byte(&mut self) -> u8 {
        assert(self.pos < self.end);
        let v = self.data[self.pos];
        self.pos += 1;
        v
    }

    pub fn take<let K: u32>(&mut self) -> [u8; K] {
        assert(self.pos + K <= self.end);
        let mut out = [0; K];
        for i in 0..K {
            out[i] = self.data[self.pos + i];
        }
        self.pos += K;
        out
    }

    pub fn expect<let K: u32>(&mut self, expected: [u8; K]) {
        assert_eq(self.take::<K>(), expected);
    }

    // The hardware profile uses two-byte lengths for DER strings in CBOR.
    pub fn certificate(&mut self) -> Certificate {
        assert_eq(self.byte(), 0x59);
        let hi = self.byte() as u32;
        let len = hi * 256 + self.byte() as u32;
        assert((len >= 256) & (len <= 1024));
        Certificate { der: self.padded::<1024>(len), len }
    }

    pub fn padded<let K: u32>(&mut self, len: u32) -> [u8; K] {
        assert(len <= K);
        assert(self.pos + len <= self.end);
        let mut out = [0; K];
        for i in 0..K {
            if i < len {
                out[i] = self.data[self.pos + i];
            }
        }
        self.pos += len;
        out
    }
}

pub fn limbs<let N: u32>(bytes: [u8; N]) -> [Field; N / 16] {
    std::static_assert(N % 16 == 0, "input must contain whole limbs");
    let mut out = [0; N / 16];
    for i in 0..N / 16 {
        let mut v: Field = 0;
        for j in 0..16 {
            v = v * 256 + bytes[i * 16 + j] as Field;
        }
        out[i] = v;
    }
    out
}
