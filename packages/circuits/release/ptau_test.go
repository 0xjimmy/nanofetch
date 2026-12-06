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
	"github.com/consensys/gnark-crypto/ecc/bn254"
	"github.com/consensys/gnark-crypto/ecc/bn254/fp"
	"github.com/consensys/gnark/backend"
	g16 "github.com/consensys/gnark/backend/groth16/bn254"
	mpc "github.com/consensys/gnark/backend/groth16/bn254/mpcsetup"
	"github.com/consensys/gnark/backend/solidity"
	cs "github.com/consensys/gnark/constraint/bn254"
	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/frontend/cs/r1cs"
)

func writeFpMont(buf *bytes.Buffer, e fp.Element) {
	for i := range 4 {
		_ = binary.Write(buf, binary.LittleEndian, e[i])
	}
}

func writeG1Mont(buf *bytes.Buffer, p bn254.G1Affine) {
	writeFpMont(buf, p.X)
	writeFpMont(buf, p.Y)
}

func writeG2Mont(buf *bytes.Buffer, p bn254.G2Affine) {
	writeFpMont(buf, p.X.A0)
	writeFpMont(buf, p.X.A1)
	writeFpMont(buf, p.Y.A0)
	writeFpMont(buf, p.Y.A1)
}

func encodeTestPtau(power uint32, commons *mpc.SrsCommons) []byte {
	var out bytes.Buffer
	out.WriteString("ptau")
	_ = binary.Write(&out, binary.LittleEndian, uint32(1))
	_ = binary.Write(&out, binary.LittleEndian, uint32(7))

	writeSec := func(id uint32, payload []byte) {
		_ = binary.Write(&out, binary.LittleEndian, id)
		_ = binary.Write(&out, binary.LittleEndian, uint64(len(payload)))
		out.Write(payload)
	}

	var hdr bytes.Buffer
	_ = binary.Write(&hdr, binary.LittleEndian, uint32(32))
	for _, w := range bn254Modulus {
		_ = binary.Write(&hdr, binary.LittleEndian, w)
	}
	_ = binary.Write(&hdr, binary.LittleEndian, power)
	_ = binary.Write(&hdr, binary.LittleEndian, uint32(28))
	writeSec(1, hdr.Bytes())

	var s2, s3, s4, s5, s6 bytes.Buffer
	for _, p := range commons.G1.Tau {
		writeG1Mont(&s2, p)
	}
	for _, p := range commons.G2.Tau {
		writeG2Mont(&s3, p)
	}
	for _, p := range commons.G1.AlphaTau {
		writeG1Mont(&s4, p)
	}
	for _, p := range commons.G1.BetaTau {
		writeG1Mont(&s5, p)
	}
	writeG2Mont(&s6, commons.G2.Beta)

	writeSec(2, s2.Bytes())
	writeSec(3, s3.Bytes())
	writeSec(4, s4.Bytes())
	writeSec(5, s5.Bytes())
	writeSec(6, s6.Bytes())
	writeSec(7, []byte("trailing-contributions-section"))
	return out.Bytes()
}

func TestFinalizeFromPtau(t *testing.T) {
	dir := t.TempDir()

	circuit, err := frontend.Compile(ecc.BN254.ScalarField(), r1cs.NewBuilder, &setupCircuit{})
	if err != nil {
		t.Fatal(err)
	}
	system := circuit.(*cs.R1CS)
	var r1csBuf bytes.Buffer
	if _, err := system.WriteTo(&r1csBuf); err != nil {
		t.Fatal(err)
	}
	r1csPath := filepath.Join(dir, "observation.r1cs")
	if err := os.WriteFile(r1csPath, r1csBuf.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	r1csHash := fmt.Sprintf("%x", sha256.Sum256(r1csBuf.Bytes()))

	// Build a power-4 (.ptau has domain 16, larger than the tiny test circuit) to also exercise truncation.
	p1 := mpc.NewPhase1(16)
	p1.Contribute()
	b1 := sha256.Sum256([]byte("ptau phase1 beacon"))
	commons := p1.Seal(b1[:])

	ptauBytes := encodeTestPtau(4, &commons)
	ptauPath := filepath.Join(dir, "test.ptau")
	if err := os.WriteFile(ptauPath, ptauBytes, 0600); err != nil {
		t.Fatal(err)
	}
	ptauHash := fmt.Sprintf("%x", sha256.Sum256(ptauBytes))

	// Exercise ContributePhase2 twice (two independent contributors).
	p2aPath := filepath.Join(dir, "phase2_0001")
	p2aHash, err := ContributePhase2(r1csPath, ptauPath, ptauHash, p2aPath, "")
	if err != nil {
		t.Fatalf("first phase2 contribute: %v", err)
	}
	p2bPath := filepath.Join(dir, "phase2_0002")
	p2bHash, err := ContributePhase2(r1csPath, ptauPath, ptauHash, p2bPath, p2aPath)
	if err != nil {
		t.Fatalf("second phase2 contribute: %v", err)
	}

	b2 := sha256.Sum256([]byte("ptau phase2 beacon"))
	spec := Transcript{
		Circuit:      r1csHash,
		Ptau:         &Contribution{File: "test.ptau", SHA256: ptauHash},
		Phase2Beacon: fmt.Sprintf("%x", b2),
		Phase2: []Contribution{
			{File: "phase2_0001", SHA256: p2aHash},
			{File: "phase2_0002", SHA256: p2bHash},
		},
	}
	raw, err := json.Marshal(spec)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "ceremony.json"), raw, 0600); err != nil {
		t.Fatal(err)
	}
	pin := fmt.Sprintf("%x", sha256.Sum256(raw))
	outDir := filepath.Join(dir, "out")
	if err := Finalize(dir, pin, outDir); err != nil {
		t.Fatalf("Finalize from ptau: %v", err)
	}

	keyRaw, err := os.ReadFile(filepath.Join(outDir, "observation.vk"))
	if err != nil {
		t.Fatal(err)
	}
	key, err := proof.LoadKey(keyRaw, sha256.Sum256(keyRaw))
	if err != nil {
		t.Fatal(err)
	}
	pkFile, err := os.Open(filepath.Join(outDir, "observation.pk"))
	if err != nil {
		t.Fatal(err)
	}
	defer pkFile.Close()
	var pk g16.ProvingKey
	if _, err := pk.ReadFrom(pkFile); err != nil {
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
	if err := key.Check(observation.MarshalSolidity(), digest); err != nil {
		t.Fatalf("proof check failed: %v", err)
	}

	// Reject a mismatched ptau SHA-256.
	if _, err := LoadPtauCommons(ptauPath, fmt.Sprintf("%x", sha256.Sum256([]byte("wrong"))), 4); err == nil {
		t.Fatal("accepted mismatched ptau sha256")
	}
}

func TestFinalizeFromExternalPtau(t *testing.T) {
	src := os.Getenv("NANOFETCH_TEST_PTAU")
	if src == "" {
		t.Skip("set NANOFETCH_TEST_PTAU to test against a downloaded Perpetual Powers of Tau file")
	}
	rawPtau, err := os.ReadFile(src)
	if err != nil {
		t.Fatal(err)
	}
	ptauHash := fmt.Sprintf("%x", sha256.Sum256(rawPtau))
	dir := t.TempDir()
	ptauPath := filepath.Join(dir, "ppot.ptau")
	if err := os.WriteFile(ptauPath, rawPtau, 0600); err != nil {
		t.Fatal(err)
	}
	circuit, err := frontend.Compile(ecc.BN254.ScalarField(), r1cs.NewBuilder, &setupCircuit{})
	if err != nil {
		t.Fatal(err)
	}
	system := circuit.(*cs.R1CS)
	var r1csBuf bytes.Buffer
	if _, err := system.WriteTo(&r1csBuf); err != nil {
		t.Fatal(err)
	}
	r1csPath := filepath.Join(dir, "observation.r1cs")
	if err := os.WriteFile(r1csPath, r1csBuf.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	p2Path := filepath.Join(dir, "phase2_0001")
	p2Hash, err := ContributePhase2(r1csPath, ptauPath, ptauHash, p2Path, "")
	if err != nil {
		t.Fatalf("ContributePhase2 with real ptau: %v", err)
	}
	b2 := sha256.Sum256([]byte("real ptau phase2 beacon"))
	spec := Transcript{
		Circuit:      fmt.Sprintf("%x", sha256.Sum256(r1csBuf.Bytes())),
		Ptau:         &Contribution{File: "ppot.ptau", SHA256: ptauHash},
		Phase2Beacon: fmt.Sprintf("%x", b2),
		Phase2:       []Contribution{{File: "phase2_0001", SHA256: p2Hash}},
	}
	raw, err := json.Marshal(spec)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "ceremony.json"), raw, 0600); err != nil {
		t.Fatal(err)
	}
	outDir := filepath.Join(dir, "out")
	if err := Finalize(dir, fmt.Sprintf("%x", sha256.Sum256(raw)), outDir); err != nil {
		t.Fatalf("Finalize with real ptau: %v", err)
	}
	keyRaw, err := os.ReadFile(filepath.Join(outDir, "observation.vk"))
	if err != nil {
		t.Fatal(err)
	}
	key, err := proof.LoadKey(keyRaw, sha256.Sum256(keyRaw))
	if err != nil {
		t.Fatal(err)
	}
	pkFile, err := os.Open(filepath.Join(outDir, "observation.pk"))
	if err != nil {
		t.Fatal(err)
	}
	defer pkFile.Close()
	var pk g16.ProvingKey
	if _, err := pk.ReadFrom(pkFile); err != nil {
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
	if err := key.Check(observation.MarshalSolidity(), digest); err != nil {
		t.Fatalf("proof check with real ptau failed: %v", err)
	}
}
