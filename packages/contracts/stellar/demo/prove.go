// Generate disposable test proofs for session IDs. This circuit does not check Nitro.
package main

import (
	"encoding/hex"
	"math/big"
	"os"
	"path/filepath"

	"github.com/0xjimmy/nanofetch/packages/circuits/proof"
	"github.com/0xjimmy/nanofetch/packages/circuits/statement"
	"github.com/consensys/gnark-crypto/ecc"
	"github.com/consensys/gnark/backend"
	"github.com/consensys/gnark/backend/groth16"
	g16 "github.com/consensys/gnark/backend/groth16/bls12-381"
	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/frontend/cs/r1cs"
	"github.com/consensys/gnark/logger"
	"golang.org/x/crypto/sha3"
)

// Match packages/circuits/proof/fixture_test.go.
type transcript struct {
	High, Low frontend.Variable `gnark:",public"`
	X, Y      frontend.Variable
}

func (c *transcript) Define(api frontend.API) error {
	commitment, err := api.(frontend.Committer).Commit(c.X, c.Y)
	if err != nil {
		return err
	}
	api.AssertIsDifferent(commitment, 0)
	api.AssertIsEqual(api.Add(c.X, 1), c.High)
	api.AssertIsEqual(api.Add(c.Y, 1), c.Low)
	return nil
}

func must(err error) {
	if err != nil {
		panic(err)
	}
}

func main() {
	logger.Disable()
	if len(os.Args) < 3 {
		panic("expected scratch directory and session IDs")
	}
	dir, err := os.MkdirTemp(os.Args[1], "test-vk-")
	must(err)
	defer os.RemoveAll(dir)
	field := ecc.BLS12_381.ScalarField()
	system, err := frontend.Compile(field, r1cs.NewBuilder, &transcript{})
	must(err)
	pk, vk, err := groth16.Setup(system)
	must(err)
	must(proof.Export(dir, vk))
	key, err := os.ReadFile(filepath.Join(dir, "compact.key"))
	must(err)
	_, err = os.Stdout.Write(key)
	must(err)
	for _, arg := range os.Args[2:] {
		raw, err := hex.DecodeString(arg)
		must(err)
		if len(raw) != 32 {
			panic("expected 32-byte ID")
		}
		limbs := statement.Limbs([32]byte(raw))
		x := new(big.Int).Sub(limbs[0], big.NewInt(1))
		y := new(big.Int).Sub(limbs[1], big.NewInt(1))
		w, err := frontend.NewWitness(&transcript{limbs[0], limbs[1], x, y}, field)
		must(err)
		p, err := groth16.Prove(system, pk, w, backend.WithProverHashToFieldFunction(sha3.NewLegacyKeccak256()))
		must(err)
		encoded := p.(*g16.Proof).MarshalSolidity()
		must(proof.Verify(vk, [32]byte(raw), encoded))
		_, err = os.Stdout.Write(encoded)
		must(err)
	}
}
