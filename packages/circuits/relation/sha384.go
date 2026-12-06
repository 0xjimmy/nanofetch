package relation

import (
	"github.com/consensys/gnark/frontend"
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

func sigma(api frontend.API, word bitWord, a, b, c int, shiftLast bool) frontend.Variable {
	var out bitWord
	for i := range out {
		z := word[(i+c)%64]
		if shiftLast && i+c >= 64 {
			z = 0
		}
		out[i] = api.Xor(api.Xor(word[(i+a)%64], word[(i+b)%64]), z)
	}
	return api.FromBinary(out[:]...)
}

func chooseAndMajority(api frontend.API, a, b, c, e, f, g bitWord) (frontend.Variable, frontend.Variable) {
	var choose, majority bitWord
	for i := range choose {
		choose[i] = api.Select(e[i], f[i], g[i])
		majority[i] = api.Select(api.Xor(a[i], b[i]), c[i], a[i])
	}
	return api.FromBinary(choose[:]...), api.FromBinary(majority[:]...)
}

// Each caller bounds the unsigned sum before discarding its carry bits.
func lowWord(api frontend.API, sum frontend.Variable, width int) bitWord {
	return bitWord(api.ToBinary(sum, width)[:64])
}

// The caller supplies zero bytes after length. Select the SHA-384 state
// after the block that contains the 128-bit bit count.
func sha384(r reader, msg []v, length v) []v {
	api := r.API
	r.between(length, 0, len(msg))
	maxBlocks := (len(msg)+16)/128 + 1
	bits := api.ToBinary(api.Add(length, 16), 16)
	last := api.FromBinary(bits[7:]...)
	count := bigEndian(api, api.Mul(length, 8), 8)
	input := make([]uints.U8, 128*maxBlocks)
	for i := range input {
		var x v = 0
		if i < len(msg) {
			x = msg[i]
		}
		x = api.Add(x, api.Mul(128, api.IsZero(api.Sub(length, i))))
		if i%128 >= 120 {
			x = api.Add(x, api.Mul(api.IsZero(api.Sub(last, i/128)), count[i%8]))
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
			x := sigma(api, words[i-15], 1, 8, 7, true)
			y := sigma(api, words[i-2], 19, 61, 6, true)
			words[i] = lowWord(api, api.Add(schedule[i-16], x, schedule[i-7], y), 66)
			schedule[i] = api.FromBinary(words[i][:]...)
		}
		a, b, c, d, e, f, g, h := state[0], state[1], state[2], state[3], state[4], state[5], state[6], state[7]
		for i := range schedule {
			choose, majority := chooseAndMajority(api, a, b, c, e, f, g)
			t1 := api.Add(api.FromBinary(h[:]...), sigma(api, e, 14, 18, 41, false), choose, roundConstants[i], schedule[i])
			newE := lowWord(api, api.Add(api.FromBinary(d[:]...), t1), 67)
			newA := lowWord(api, api.Add(t1, sigma(api, a, 28, 34, 39, false), majority), 67)
			a, b, c, d, e, f, g, h = newA, a, b, c, newE, e, f, g
		}
		for i, v := range [8]bitWord{a, b, c, d, e, f, g, h} {
			state[i] = lowWord(api, api.Add(api.FromBinary(state[i][:]...), api.FromBinary(v[:]...)), 65)
		}
		active := api.IsZero(api.Sub(last, block))
		for i := range result {
			offset := (7 - i%8) * 8
			octet := api.FromBinary(state[i/8][offset : offset+8]...)
			result[i] = api.Add(result[i], api.Mul(active, octet))
		}
		input = input[128:]
	}
	return result
}
