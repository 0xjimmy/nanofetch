package release

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"github.com/0xjimmy/nanofetch/packages/circuits/proof"
	"github.com/consensys/gnark-crypto/ecc"
	"github.com/consensys/gnark/backend"
	"github.com/consensys/gnark/backend/groth16"
	g16 "github.com/consensys/gnark/backend/groth16/bls12-381"
	"github.com/consensys/gnark/constraint"
	cs "github.com/consensys/gnark/constraint/bls12-381"
	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/frontend/cs/r1cs"
	"golang.org/x/crypto/sha3"
)

type setupCircuit struct {
	High, Low frontend.Variable `gnark:",public"`
	X, Y      frontend.Variable
}

func (c *setupCircuit) Define(api frontend.API) error {
	v, err := api.(frontend.Committer).Commit(c.X, c.Y)
	if err != nil {
		return err
	}
	api.AssertIsDifferent(v, 0)
	api.AssertIsEqual(c.High, api.Add(c.X, 1))
	api.AssertIsEqual(c.Low, api.Add(c.Y, 1))
	return nil
}

func smallR1CS(t *testing.T) *cs.R1CS {
	t.Helper()
	system, err := frontend.Compile(ecc.BLS12_381.ScalarField(), r1cs.NewBuilder, &setupCircuit{})
	if err != nil {
		t.Fatal(err)
	}
	return system.(*cs.R1CS)
}

func proveWithKeys(t *testing.T, s *cs.R1CS, pk groth16.ProvingKey, vk groth16.VerifyingKey) {
	t.Helper()
	w, err := frontend.NewWitness(&setupCircuit{High: 3, Low: 4, X: 2, Y: 3}, ecc.BLS12_381.ScalarField())
	if err != nil {
		t.Fatal(err)
	}
	p, err := g16.Prove(s, pk.(*g16.ProvingKey), w, backend.WithProverHashToFieldFunction(sha3.NewLegacyKeccak256()))
	if err != nil {
		t.Fatal(err)
	}
	var id [32]byte
	id[15], id[31] = 3, 4
	if err := proof.Verify(vk, id, p.MarshalSolidity()); err != nil {
		t.Fatal(err)
	}
	id[15]++
	if proof.Verify(vk, id, p.MarshalSolidity()) == nil {
		t.Fatal("accepted different public input")
	}
}

func ceremonyDigest(raw []byte) string { return fmt.Sprintf("%x", sha256.Sum256(raw)) }

func TestRegistrationCeremony(t *testing.T) {
	dir := t.TempDir()
	path := func(name string) string { return filepath.Join(dir, name) }
	read := func(name string) []byte {
		t.Helper()
		b, err := os.ReadFile(path(name))
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	save := func(name string, b []byte) string {
		t.Helper()
		if err := os.WriteFile(path(name), b, 0600); err != nil {
			t.Fatal(err)
		}
		return ceremonyDigest(b)
	}
	record := func(spec Transcript) string {
		t.Helper()
		raw, err := json.Marshal(spec)
		if err != nil {
			t.Fatal(err)
		}
		return save("ceremony.json", raw)
	}
	s := smallR1CS(t)
	if err := writeCeremonyFile(path("registration.r1cs"), s.WriteTo); err != nil {
		t.Fatal(err)
	}
	spec := Transcript{
		Circuit:        ceremonyDigest(read("registration.r1cs")),
		DomainSize:     ecc.NextPowerOfTwo(uint64(s.GetNbConstraints())),
		CommittedWires: len(s.GetCommitments().(constraint.Groth16Commitments)[0].PrivateCommitted),
	}
	for _, name := range []string{"a", "b"} {
		if err := ContributePhase1(dir, record(spec), path(name)); err != nil {
			t.Fatal(err)
		}
		spec.Phase1 = append(spec.Phase1, Contribution{name, ceremonyDigest(read(name))})
	}
	spec.Phase1Beacon = ceremonyDigest([]byte("first beacon"))
	for _, name := range []string{"c", "d"} {
		if err := ContributePhase2(dir, record(spec), path(name)); err != nil {
			t.Fatal(err)
		}
		spec.Phase2 = append(spec.Phase2, Contribution{name, ceremonyDigest(read(name))})
	}
	spec.Phase2Beacon = ceremonyDigest([]byte("second beacon"))
	pin := record(spec)
	if err := Finalize(dir, pin, path("out")); err != nil {
		t.Fatal(err)
	}
	if err := Finalize(dir, pin, path("again")); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"registration.r1cs", "registration.pk", "registration.pk.raw", "registration.vk", "ceremony.json", "Verifier.sol", "compact.key", "vk.json"} {
		data := read("out/" + name)
		if len(data) == 0 || !bytes.Equal(data, read("again/"+name)) {
			t.Fatalf("unstable %s", name)
		}
	}
	var m Manifest
	m.Proof.Constraints = s.GetNbConstraints()
	pins := make(map[string]string)
	m.Proof.Artifacts = pins
	for _, name := range []string{"registration.r1cs", "registration.vk", "registration.pk", "registration.pk.raw"} {
		pins[name] = "0x" + ceremonyDigest(read("out/"+name))
	}
	vk, err := m.LoadVK(path("out"))
	if err != nil {
		t.Fatal(err)
	}
	rawKey := read("out/registration.pk.raw")
	checkProver := func() {
		t.Helper()
		system, pk, err := m.LoadProver(path("out"))
		if err != nil {
			t.Fatal(err)
		}
		var encoded bytes.Buffer
		if _, err := pk.WriteRawTo(&encoded); err != nil || !bytes.Equal(encoded.Bytes(), rawKey) {
			t.Fatal("raw proving key does not match the ceremony output", err)
		}
		proveWithKeys(t, system.(*cs.R1CS), pk, vk)
	}
	checkProver()
	tampered := bytes.Clone(rawKey)
	tampered[0] ^= 1
	save("out/registration.pk.raw", tampered)
	if _, _, err := m.LoadProver(path("out")); err == nil || err.Error() != "registration.pk.raw digest mismatch" {
		t.Fatalf("expected raw key digest mismatch, got %v", err)
	}
	delete(pins, "registration.pk.raw")
	checkProver()
	reject := func(pin string) {
		t.Helper()
		if err := Finalize(dir, pin, path("bad")); err == nil {
			t.Fatal("accepted invalid ceremony")
		}
		if _, err := os.Stat(path("bad")); !os.IsNotExist(err) {
			t.Fatal("published failed setup")
		}
	}
	reject("0x" + pin)
	raw := read("ceremony.json")
	reject(save("ceremony.json", append([]byte(`{"domainSize":8,`), raw[1:]...)))
	reject(save("ceremony.json", append([]byte(`{"ptau":{},`), raw[1:]...)))
	reject(save("ceremony.json", append([]byte(`{"filecoin":null,`), raw[1:]...)))
	for _, change := range []func(*Transcript){
		func(s *Transcript) { s.Circuit = pin },
		func(s *Transcript) { s.CommittedWires++ },
		func(s *Transcript) { s.DomainSize *= 2 },
		func(s *Transcript) { s.Phase1 = nil },
		func(s *Transcript) { s.Phase2 = nil },
		func(s *Transcript) { s.Phase2Beacon = s.Phase1Beacon },
		func(s *Transcript) { s.Phase1Beacon = fmt.Sprintf("%064d", 0) },
		func(s *Transcript) { s.Phase1 = []Contribution{s.Phase1[1], s.Phase1[0]} },
		func(s *Transcript) { s.Phase2 = []Contribution{s.Phase2[1], s.Phase2[0]} },
		func(s *Transcript) { s.Phase2 = []Contribution{{"../c", s.Phase2[0].SHA256}} },
	} {
		bad := spec
		change(&bad)
		reject(record(bad))
	}
	good := read("d")
	bad := bytes.Clone(good)
	bad[len(bad)-1] ^= 1
	save("d", bad)
	reject(record(spec))
	// Keep the correct challenge and delta proof but restore the prior sigma proof.
	sigma := bytes.Clone(good)
	start := len(good) - challengeSize - updateSize
	copy(sigma[start:start+updateSize], read("c")[start:start+updateSize])
	oversized := bytes.Clone(good)
	binary.BigEndian.PutUint32(oversized[2+g1Size:], ^uint32(0))
	for _, b := range [][]byte{bad, sigma, oversized, append(bytes.Clone(good), 0), good[:len(good)-1]} {
		spec.Phase2[1].SHA256 = save("d", b)
		reject(record(spec))
	}
}
