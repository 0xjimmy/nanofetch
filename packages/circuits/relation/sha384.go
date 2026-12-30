package relation

import (
	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/std/lookup/logderivlookup"
	"github.com/consensys/gnark/std/math/uints"
)

// Little-endian bits. Rotations only reorder references in the constraint system.
type bitWord [64]frontend.Variable

func constantWord(value uint64) (word bitWord) {
	for i := range word {
		word[i] = (value >> i) & 1
	}
	return word
}

type sha384Tables struct {
	xor, maj, ch logderivlookup.Table
}

// All copies of the reader share these tables, including the certificate cursors.
func (t *sha384Tables) init(api frontend.API) {
	t.xor, t.maj, t.ch = logderivlookup.New(api), logderivlookup.New(api), logderivlookup.New(api)
	for idx := range 4096 {
		var xor, maj, ch int
		for j := range 6 {
			d := (idx >> (2 * j)) & 3
			xor |= (d & 1) << j
			maj |= (d >> 1) << j
		}
		for j := range 4 {
			d := (idx >> (3 * j)) & 7
			e, f, g := d>>2, (d>>1)&1, d&1
			ch |= ((e & f) | ((1 - e) & g)) << j
		}
		t.xor.Insert(xor)
		t.maj.Insert(maj)
		t.ch.Insert(ch)
	}
}

// Each 12-bit index packs six bit sums or four ordered bit triples.
// The table returns one bit per digit, with the low bit first.
func lookupWord(api frontend.API, table logderivlookup.Table, digitBits int, digits [64]v) v {
	width := 12 / digitBits
	chunks := make([]v, (64+width-1)/width)
	for k := range chunks {
		var chunk v = 0
		for j := range min(width, 64-k*width) {
			chunk = api.Add(chunk, api.Mul(digits[k*width+j], 1<<(digitBits*j)))
		}
		chunks[k] = chunk
	}
	var word v = 0
	for k, out := range table.Lookup(chunks...) {
		word = api.Add(word, api.Mul(out, uint64(1)<<(width*k)))
	}
	return word
}

func sigma(api frontend.API, tbl *sha384Tables, word bitWord, a, b, c int, shiftLast bool) v {
	var sums [64]v
	for i := range sums {
		z := word[(i+c)%64]
		if shiftLast && i+c >= 64 {
			z = 0
		}
		sums[i] = api.Add(word[(i+a)%64], word[(i+b)%64], z)
	}
	return lookupWord(api, tbl.xor, 2, sums)
}

func chooseAndMajority(api frontend.API, tbl *sha384Tables, a, b, c, e, f, g bitWord) (v, v) {
	var triples, sums [64]v
	for i := range triples {
		triples[i] = api.Add(api.Mul(4, e[i]), api.Mul(2, f[i]), g[i])
		sums[i] = api.Add(a[i], b[i], c[i])
	}
	return lookupWord(api, tbl.ch, 3, triples), lookupWord(api, tbl.maj, 2, sums)
}

// Each caller bounds the unsigned sum before discarding its carry bits.
func lowWord(api frontend.API, sum frontend.Variable, width int) bitWord {
	return bitWord(api.ToBinary(sum, width)[:64])
}

// The caller supplies zero bytes after length. Select the SHA-384 state
// after the block that contains the 128-bit bit count.
func sha384(r reader, msg []v, length v, mask []v) []v {
	api, tbl := r.API, r.tables
	if tbl.xor == nil {
		tbl.init(api)
	}
	if mask == nil {
		mask = prefixMask(api, length, len(msg))
	}
	maxBlocks := (len(msg)+16)/128 + 1
	bits := api.ToBinary(api.Add(length, 16), 16)
	last := api.FromBinary(bits[7:]...)
	count := bigEndian(api, api.Mul(length, 8), 8)
	isLast := make([]v, maxBlocks)
	for block := range isLast {
		isLast[block] = api.IsZero(api.Sub(last, block))
	}
	input := make([]uints.U8, 128*maxBlocks)
	var prev v = 1
	for i := range input {
		var x, curr v = 0, 0
		if i < len(msg) {
			x, curr = msg[i], mask[i]
		}
		// The mask falls from one to zero at the first padding byte.
		x = api.Add(x, api.Mul(128, api.Sub(prev, curr)))
		prev = curr
		if i%128 >= 120 {
			x = api.Add(x, api.Mul(isLast[i/128], count[i%8]))
		}
		input[i] = uints.U8{Val: x}
	}
	result := make([]v, 48)
	for i := range result {
		result[i] = 0
	}
	var state [8]bitWord
	for i, v := range initialState {
		state[i] = constantWord(v)
	}
	for block := 0; len(input) > 0; block++ {
		var schedule [80]frontend.Variable
		var words [80]bitWord
		for i := 0; i < 16; i++ {
			for j := 0; j < 8; j++ {
				// This decomposition also constrains the original input byte.
				copy(words[i][j*8:], api.ToBinary(input[i*8+7-j].Val, 8))
			}
			schedule[i] = api.FromBinary(words[i][:]...)
		}
		for i := 16; i < 80; i++ {
			x := sigma(api, tbl, words[i-15], 1, 8, 7, true)
			y := sigma(api, tbl, words[i-2], 19, 61, 6, true)
			words[i] = lowWord(api, api.Add(schedule[i-16], x, schedule[i-7], y), 66)
			schedule[i] = api.FromBinary(words[i][:]...)
		}
		a, b, c, d, e, f, g, h := state[0], state[1], state[2], state[3], state[4], state[5], state[6], state[7]
		for i := range schedule {
			choose, majority := chooseAndMajority(api, tbl, a, b, c, e, f, g)
			t1 := api.Add(api.FromBinary(h[:]...), sigma(api, tbl, e, 14, 18, 41, false), choose, roundConstants[i], schedule[i])
			newE := lowWord(api, api.Add(api.FromBinary(d[:]...), t1), 67)
			newA := lowWord(api, api.Add(t1, sigma(api, tbl, a, 28, 34, 39, false), majority), 67)
			a, b, c, d, e, f, g, h = newA, a, b, c, newE, e, f, g
		}
		for i, v := range [8]bitWord{a, b, c, d, e, f, g, h} {
			state[i] = lowWord(api, api.Add(api.FromBinary(state[i][:]...), api.FromBinary(v[:]...)), 65)
		}
		for i := range result {
			offset := (7 - i%8) * 8
			octet := api.FromBinary(state[i/8][offset : offset+8]...)
			result[i] = api.Add(result[i], api.Mul(isLast[block], octet))
		}
		input = input[128:]
	}
	return result
}
