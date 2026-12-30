package relation

import (
	"crypto/sha512"
	"fmt"
	"math/big"
	"testing"

	"github.com/consensys/gnark-crypto/ecc"
	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/std/math/cmp"
	"github.com/consensys/gnark/test"
)

type hashOracle struct {
	Length  v
	Message [257]v
	Digest  [48]v
}

func (c *hashOracle) Define(api frontend.API) error {
	r := reader{API: api, small: cmp.NewBoundedComparator(api, big.NewInt(1<<24), false)}
	equal(api, sha384(r, c.Message[:], c.Length), c.Digest[:])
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
			for i, b := range sha512.Sum384(raw) {
				w.Digest[i] = b
			}
			if err := test.IsSolved(&hashOracle{}, &w, ecc.BLS12_381.ScalarField()); err != nil {
				t.Fatal(err)
			}
		})
	}
}
