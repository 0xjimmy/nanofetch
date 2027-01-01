package relation

import (
	"crypto/sha512"
	"fmt"
	"testing"

	"github.com/consensys/gnark-crypto/ecc"
	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/test"
)

type maskCircuit struct{ Size v }

func (c *maskCircuit) Define(api frontend.API) error {
	prefixMask(api, c.Size, 4)
	return nil
}

func TestPrefixMask(t *testing.T) {
	for _, size := range []int{-1, 0, 4, 5} {
		err := test.IsSolved(&maskCircuit{}, &maskCircuit{Size: size}, ecc.BLS12_381.ScalarField())
		if (err == nil) != (size >= 0 && size <= 4) {
			t.Fatalf("unexpected result for size %d: %v", size, err)
		}
	}
}

type hashOracle struct {
	Length  v
	Message [257]v
	Digest  [48]v
}

func (c *hashOracle) Define(api frontend.API) error {
	equal(api, sha384(newReader(api, nil), c.Message[:], c.Length, nil), c.Digest[:])
	return nil
}

func TestSHA384Padding(t *testing.T) {
	for _, length := range []int{0, 1, 111, 112, 127, 128, 129, 239, 240, 255, 256, 257} {
		t.Run(fmt.Sprint(length), func(t *testing.T) {
			raw := make([]byte, length)
			var w hashOracle
			w.Length = length
			for i := range w.Message {
				w.Message[i] = 0
				if i < length {
					raw[i] = byte(i*19 + 11)
					w.Message[i] = raw[i]
				}
			}
			digest := sha512.Sum384(raw)
			for i, b := range digest {
				w.Digest[i] = b
			}
			if err := test.IsSolved(&hashOracle{}, &w, ecc.BLS12_381.ScalarField()); err != nil {
				t.Fatal(err)
			}
			if length == 112 {
				w.Digest[0] = digest[0] ^ 1
				if err := test.IsSolved(&hashOracle{}, &w, ecc.BLS12_381.ScalarField()); err == nil {
					t.Fatal("accepted modified SHA-384 digest")
				}
			}
		})
	}
}
