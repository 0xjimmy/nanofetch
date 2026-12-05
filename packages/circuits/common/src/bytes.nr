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

pub fn u64_be(bytes: [u8; 8]) -> u64 {
    let mut v: u64 = 0;
    for i in 0..8 {
        v = v * 256 + bytes[i] as u64;
    }
    v
}

#[test]
fn test_limbs_packing() {
    let mut input = [0; 32];
    input[15] = 0x2a;
    input[16] = 0x01;
    input[31] = 0xff;
    let packed = limbs(input);
    assert_eq(packed[0], 0x2a);
    assert_eq(packed[1], 0x010000000000000000000000000000ff);
}

#[test]
fn test_cursor_take_and_padded() {
    let mut c = Cursor { data: [1, 2, 3, 4, 5, 6], pos: 0, end: 6 };
    c.expect([1, 2]);
    let p = c.padded::<4>(3);
    assert_eq(p, [3, 4, 5, 0]);
    assert_eq(c.byte(), 6);
    assert_eq(c.pos, c.end);
}
