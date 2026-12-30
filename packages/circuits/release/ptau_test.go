package release

import (
	"bytes"
	"crypto/sha256"
	"os"
	"testing"

	"github.com/consensys/gnark-crypto/ecc"
	mpc "github.com/consensys/gnark/backend/groth16/bls12-381/mpcsetup"
)

// The five ranges in docs/research/backends.md contain only eight powers.
// This fixture checks interoperability and must never qualify for release.
func TestFilecoinChallenge19(t *testing.T) {
	const name = "ptau_challenge_19.bin"
	b, err := os.ReadFile(name)
	if err != nil {
		t.Fatal(err)
	}
	if ceremonyDigest(b) != "e25b1207cef3ab12f39cc29760c3c8028742441124c80b7cd1d7598e59e4cbfd" {
		t.Fatal("wrong Filecoin fixture")
	}
	root, err := os.OpenRoot(".")
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	if _, err := importFilecoin(root, name, 8); err == nil {
		t.Fatal("accepted sample as complete transcript")
	}
	s := smallR1CS(t)
	n := int(ecc.NextPowerOfTwo(uint64(s.GetNbConstraints())))
	c, err := readChallenge(bytes.NewReader(b), 8, n)
	if err != nil {
		t.Fatal(err)
	}
	first, err := importPowers(c)
	if err != nil {
		t.Fatal(err)
	}
	b1 := sha256.Sum256([]byte("beacon 1"))
	b2 := sha256.Sum256([]byte("beacon 2"))
	commons := first.Seal(b1[:])
	var second mpc.Phase2
	second.Initialize(s, &commons)
	second.Contribute()
	pk, vk, err := mpc.VerifyPhase2(s, &commons, b2[:], &second)
	if err != nil {
		t.Fatal(err)
	}
	proveWithKeys(t, s, pk, vk)
	for _, invalid := range [][]byte{b[:len(b)-1], append(bytes.Clone(b), 0), bytes.Clone(b)} {
		if len(invalid) == len(b) {
			// Replace the last alpha power with a different valid G1 point.
			copy(invalid[3040+7*96:], b[3040:3040+96])
		}
		if _, err := readChallenge(bytes.NewReader(invalid), 8, 8); err == nil {
			t.Fatal("accepted malformed powers")
		}
	}
}
