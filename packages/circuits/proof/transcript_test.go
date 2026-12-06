package proof_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	compactvk "github.com/0xjimmy/nanofetch/packages/circuits/compact"
	"math/big"
	"os"
	"path/filepath"
	"testing"

	"github.com/0xjimmy/nanofetch/packages/circuits/proof"
	"github.com/0xjimmy/nanofetch/packages/circuits/statement"
	"github.com/consensys/gnark-crypto/ecc"
	"github.com/consensys/gnark/backend"
	g16 "github.com/consensys/gnark/backend/groth16/bn254"
	"github.com/consensys/gnark/backend/solidity"
	cs "github.com/consensys/gnark/constraint/bn254"
	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/frontend/cs/r1cs"
)

// This disposable circuit exercises the wire transcript for both limbs and one private commitment.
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
func TestConsumerTranscript(t *testing.T) {
	system, err := frontend.Compile(ecc.BN254.ScalarField(), r1cs.NewBuilder, &transcript{})
	if err != nil {
		t.Fatal(err)
	}
	var pk g16.ProvingKey
	var vk g16.VerifyingKey
	if err = g16.Setup(system.(*cs.R1CS), &pk, &vk); err != nil {
		t.Fatal(err)
	}
	var raw, contract, compact bytes.Buffer
	if _, err = vk.WriteTo(&raw); err != nil {
		t.Fatal(err)
	}
	key, err := proof.LoadKey(raw.Bytes(), sha256.Sum256(raw.Bytes()))
	if err != nil {
		t.Fatal(err)
	}
	if err = key.Export(&contract, &compact); err != nil {
		t.Fatal(err)
	}
	if compact.Len() != 960 {
		t.Fatal(compact.Len())
	}
	var policy, feed [32]byte
	policy[31] = 1
	feed[31] = 2
	context := [32]byte{21, 10, 118, 201, 30, 173, 151, 7, 133, 45, 77, 34, 5, 173, 232, 87, 213, 62, 85, 102, 162, 201, 194, 212, 178, 160, 193, 13, 60, 223, 70, 139}
	payload := make([]byte, 75)
	binary.BigEndian.PutUint64(payload, 1850000000000)
	binary.BigEndian.PutUint64(payload[8:], 1850000000001)
	pre := append([]byte("nanofetch:challenge:v3"), context[:]...)
	pre = binary.BigEndian.AppendUint64(pre, 1)
	challenge := sha256.Sum256(append(pre, make([]byte, 32)...))
	copy(payload[25:57], challenge[:])
	payload[58] = 16
	payload[74] = 42
	const from = 1849999990000
	const until = 1850000100000
	digest, err := statement.Digest(policy, feed, payload, from, until)
	if err != nil {
		t.Fatal(err)
	}
	limbs := statement.Limbs(digest)
	w, err := frontend.NewWitness(&transcript{limbs[0], limbs[1], new(big.Int).Sub(limbs[0], big.NewInt(1)), new(big.Int).Sub(limbs[1], big.NewInt(1))}, ecc.BN254.ScalarField())
	if err != nil {
		t.Fatal(err)
	}
	p, err := g16.Prove(system.(*cs.R1CS), &pk, w, solidity.WithProverTargetSolidityVerifier(backend.GROTH16))
	if err != nil {
		t.Fatal(err)
	}
	encoded := p.MarshalSolidity()
	compactKeyBytes := compact.Bytes()
	browser, err := compactvk.Load(compactKeyBytes, sha256.Sum256(compactKeyBytes))
	if err != nil || !browser.Verify(encoded, digest) {
		t.Fatalf("compact verifier: %v", err)
	}
	if err = key.Check(encoded, digest); err != nil {
		t.Fatal(err)
	}
	for _, index := range []int{0, 64, 192, 256, 320} {
		bad := append([]byte{}, encoded...)
		clear(bad[index : index+64])
		if key.Check(bad, digest) == nil || browser.Verify(bad, digest) {
			t.Fatal("accepted altered proof point", index)
		}
	}
	wrong := digest
	wrong[0] ^= 1
	if key.Check(encoded, wrong) == nil {
		t.Fatal("accepted incorrect public input")
	}
	if dir := os.Getenv("NANOFETCH_TRANSCRIPT_TEST_DIR"); dir != "" {
		data := binary.BigEndian.AppendUint64(nil, from)
		data = binary.BigEndian.AppendUint64(data, until)
		data = append(data, payload...)
		data = append(data, encoded...)
		for name, contents := range map[string][]byte{"input.bin": data, "digest.bin": digest[:], "compact.key": compact.Bytes(), "test.vk": raw.Bytes(), "Verifier.sol": contract.Bytes()} {
			if err = os.WriteFile(filepath.Join(dir, name), contents, 0600); err != nil {
				t.Fatal(err)
			}
		}
	}
}
