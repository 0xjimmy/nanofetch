package proof

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"testing"

	"github.com/0xjimmy/nanofetch/packages/circuits/compact"
	"github.com/0xjimmy/nanofetch/packages/circuits/statement"
	"github.com/consensys/gnark-crypto/ecc"
	"github.com/consensys/gnark/backend"
	"github.com/consensys/gnark/backend/groth16"
	g16 "github.com/consensys/gnark/backend/groth16/bls12-381"
	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/frontend/cs/r1cs"
)

// This disposable circuit checks the transcript only. It proves no Nitro statement.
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

const vectors = "../testdata/v1-vectors"

func read(t *testing.T, path string) []byte {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func session(t *testing.T, name string) statement.Session {
	t.Helper()
	var s statement.Session
	if err := json.Unmarshal(read(t, filepath.Join(vectors, name)), &s); err != nil {
		t.Fatal(err)
	}
	if err := s.Validate(s.DeploymentID, 86400); err != nil {
		t.Fatal(err)
	}
	return s
}

func fixtureKey(t *testing.T) *g16.VerifyingKey {
	t.Helper()
	var vk g16.VerifyingKey
	b := read(t, vectors+"/registration.vk")
	if n, err := vk.ReadFrom(bytes.NewReader(b)); err != nil || n != int64(len(b)) {
		t.Fatalf("read %d key bytes: %v", n, err)
	}
	return &vk
}

func TestPinnedExports(t *testing.T) {
	for name, pin := range map[string]string{
		"registration.vk":        "2a02f8398c338d84a27c4f5dce2cb6489d61f191ee918e89108467bfa5b686b7",
		"compact.key":            "1b84aa9826f63a505fadfa2dc8c1b5c810272719fa3e0a27eab50dd1a6db64a3",
		"Verifier.sol":           "bddf1dbe72bba287e882a67c0b82e49585cc76392ecdb2bc48073a1187bf018f",
		"vk.json":                "7c2a06808d9c2924e5048a08c83add0427129156e755e3efd2a7519b42b9bbb1",
		"session-valid.json":     "c008d9fe8fe59b9051688ac5137a2d7a95994e3c9eced55f13391f2def5b2e6e",
		"session-rotated.json":   "c79ad8e5f5c7a702f0aba1f6430647e78fe046249625cbb2632b343865143b51",
		"sessions-negative.json": "796b6509479f10fda07c7e15059c3eb1ca86f5a24dcb33deb79c3acc479c716c",
	} {
		if got := fmt.Sprintf("%x", sha256.Sum256(read(t, filepath.Join(vectors, name)))); got != pin {
			t.Errorf("%s digest changed to %s", name, got)
		}
	}
	dir := t.TempDir()
	if err := Export(dir, fixtureKey(t)); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"compact.key", "Verifier.sol", "vk.json"} {
		if !bytes.Equal(read(t, filepath.Join(dir, name)), read(t, filepath.Join(vectors, name))) {
			t.Errorf("%s export changed", name)
		}
	}
}

func TestSessions(t *testing.T) {
	vk := fixtureKey(t)
	b := read(t, vectors+"/compact.key")
	key, err := compact.Load(b, sha256.Sum256(b))
	if err != nil {
		t.Fatal(err)
	}
	first := session(t, "session-valid.json")
	rotated := session(t, "session-rotated.json")
	var example struct {
		SessionID    string
		PublicInputs [2]string
	}
	if err := json.Unmarshal(read(t, "../../../docs/examples/registration.json"), &example); err != nil {
		t.Fatal(err)
	}
	if statement.Hex(first.SessionID[:]) != example.SessionID || statement.Hex(first.SessionID[:16]) != example.PublicInputs[0] ||
		statement.Hex(first.SessionID[16:]) != example.PublicInputs[1] || first.KeyHash == rotated.KeyHash ||
		first.DeploymentID != rotated.DeploymentID || first.ExpiresAtMs != rotated.IssuedAtMs {
		t.Fatal("session fixtures do not match the example and rotation")
	}
	for _, s := range []statement.Session{first, rotated} {
		if err := Verify(vk, s.SessionID, s.RegistrationProof); err != nil {
			t.Fatal(err)
		}
		if !key.Verify(s.RegistrationProof, s.SessionID) {
			t.Fatal("compact verification failed")
		}
		for _, i := range []int{0, 16} {
			id := s.SessionID
			id[i] ^= 1
			if Verify(vk, id, s.RegistrationProof) == nil || key.Verify(s.RegistrationProof, id) {
				t.Fatal("accepted wrong limb", i)
			}
		}
	}
	var bad map[string]json.RawMessage
	if err := json.Unmarshal(read(t, vectors+"/sessions-negative.json"), &bad); err != nil {
		t.Fatal(err)
	}
	for name, raw := range bad {
		var s statement.Session
		if err := json.Unmarshal(raw, &s); err != nil {
			if name != "trailingByte" && name != "missingCommitmentAndPok" {
				t.Fatal(name, err)
			}
			continue
		}
		if Verify(vk, s.SessionID, s.RegistrationProof) == nil || key.Verify(s.RegistrationProof, s.SessionID) {
			t.Error("accepted altered session", name)
		}
	}
}

func TestDisposableProof(t *testing.T) {
	field := ecc.BLS12_381.ScalarField()
	system, err := frontend.Compile(field, r1cs.NewBuilder, &transcript{})
	if err != nil {
		t.Fatal(err)
	}
	pk, vk, err := groth16.Setup(system)
	if err != nil {
		t.Fatal(err)
	}
	p, err := NewProver(system, pk, vk)
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	s := session(t, "session-valid.json")
	limbs := statement.Limbs(s.SessionID)
	x := new(big.Int).Sub(limbs[0], big.NewInt(1))
	y := new(big.Int).Sub(limbs[1], big.NewInt(1))
	w, err := frontend.NewWitness(&transcript{limbs[0], limbs[1], x, y}, field)
	if err != nil {
		t.Fatal(err)
	}
	first, err := p.prove(w)
	if err != nil {
		t.Fatal(err)
	}
	second, err := p.prove(w)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Equal(first[384:480], second[384:480]) || bytes.Equal(first[:384], second[:384]) {
		t.Fatal("reused commitment mask or proof randomness")
	}
	if err := Verify(vk, s.SessionID, first); err != nil {
		t.Fatal(err)
	}
	if Verify(vk, s.SessionID, s.RegistrationProof) == nil {
		t.Fatal("accepted another setup")
	}
	if _, err := NewProver(system, pk, fixtureKey(t)); err == nil {
		t.Fatal("accepted mismatched keys")
	}
	wrong, err := groth16.Prove(system, pk, w, backend.WithProverHashToFieldFunction(sha256.New()))
	if err != nil {
		t.Fatal(err)
	}
	if Verify(vk, s.SessionID, wrong.(*g16.Proof).MarshalSolidity()) == nil {
		t.Fatal("accepted SHA-256 challenge")
	}
}
