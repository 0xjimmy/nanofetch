package release

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"github.com/0xjimmy/nanofetch/packages/circuits/proof"
	"github.com/consensys/gnark-crypto/ecc"
	"github.com/consensys/gnark/backend"
	g16 "github.com/consensys/gnark/backend/groth16/bn254"
	mpc "github.com/consensys/gnark/backend/groth16/bn254/mpcsetup"
	"github.com/consensys/gnark/backend/solidity"
	cs "github.com/consensys/gnark/constraint/bn254"
	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/frontend/cs/r1cs"
	"io"
	"os"
	"path/filepath"
	"testing"
)

type setupCircuit struct {
	A, B frontend.Variable `gnark:",public"`
	X, Y frontend.Variable
}

func (c *setupCircuit) Define(api frontend.API) error {
	v, err := api.(frontend.Committer).Commit(c.X, c.Y)
	if err != nil {
		return err
	}
	api.AssertIsDifferent(v, 0)
	api.AssertIsEqual(c.A, api.Add(c.X, 1))
	api.AssertIsEqual(c.B, api.Add(c.Y, 1))
	return nil
}
func TestVerifyCeremony(t *testing.T) {
	dir := t.TempDir()
	save := func(name string, v io.WriterTo) Contribution {
		t.Helper()
		var b bytes.Buffer
		if _, err := v.WriteTo(&b); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, name), b.Bytes(), 0600); err != nil {
			t.Fatal(err)
		}
		return Contribution{name, fmt.Sprintf("%x", sha256.Sum256(b.Bytes()))}
	}
	circuit, err := frontend.Compile(ecc.BN254.ScalarField(), r1cs.NewBuilder, &setupCircuit{})
	if err != nil {
		t.Fatal(err)
	}
	system := circuit.(*cs.R1CS)
	b1 := sha256.Sum256([]byte("phase one test beacon"))
	b2 := sha256.Sum256([]byte("phase two test beacon"))
	p1 := mpc.NewPhase1(ecc.NextPowerOfTwo(uint64(system.GetNbConstraints())))
	p1.Contribute()
	spec := Transcript{Circuit: save("observation.r1cs", system).SHA256, Phase1Beacon: fmt.Sprintf("%x", b1), Phase2Beacon: fmt.Sprintf("%x", b2), Phase1: []Contribution{save("phase1", p1)}}
	common := p1.Seal(b1[:])
	var p2 mpc.Phase2
	p2.Initialize(system, &common)
	p2.Contribute()
	spec.Phase2 = []Contribution{save("phase2", &p2)}
	raw, err := json.Marshal(spec)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(dir, "ceremony.json"), raw, 0600); err != nil {
		t.Fatal(err)
	}
	pin := fmt.Sprintf("%x", sha256.Sum256(raw))
	if err = Finalize(dir, pin, filepath.Join(dir, "out")); err != nil {
		t.Fatal(err)
	}
	keyRaw, err := os.ReadFile(filepath.Join(dir, "out", "observation.vk"))
	if err != nil {
		t.Fatal(err)
	}
	key, err := proof.LoadKey(keyRaw, sha256.Sum256(keyRaw))
	if err != nil {
		t.Fatal(err)
	}
	pkFile, err := os.Open(filepath.Join(dir, "out", "observation.pk"))
	if err != nil {
		t.Fatal(err)
	}
	defer pkFile.Close()
	var pk g16.ProvingKey
	if _, err = pk.ReadFrom(pkFile); err != nil {
		t.Fatal(err)
	}
	w, err := frontend.NewWitness(&setupCircuit{A: 3, B: 4, X: 2, Y: 3}, ecc.BN254.ScalarField())
	if err != nil {
		t.Fatal(err)
	}
	observation, err := g16.Prove(system, &pk, w, solidity.WithProverTargetSolidityVerifier(backend.GROTH16))
	if err != nil {
		t.Fatal(err)
	}
	var digest [32]byte
	binary.BigEndian.PutUint64(digest[8:16], 3)
	binary.BigEndian.PutUint64(digest[24:], 4)
	if err = key.Check(observation.MarshalSolidity(), digest); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(dir, "phase2"), []byte("changed"), 0600); err != nil {
		t.Fatal(err)
	}
	if err = Finalize(dir, pin, filepath.Join(dir, "altered")); err == nil {
		t.Fatal("accepted changed contribution")
	}
}
