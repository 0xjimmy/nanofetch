// Package release authenticates circuit artifacts before gnark reads them.
package release

import (
	"crypto/sha256"
	"fmt"
	"github.com/0xjimmy/nanofetch/packages/circuits/statement"
	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
	g16 "github.com/consensys/gnark/backend/groth16/bn254"
	"github.com/consensys/gnark/constraint"
	cs "github.com/consensys/gnark/constraint/bn254"
	"io"
	"os"
	"path/filepath"
)

type Manifest struct {
	Profile      string            `json:"profileId"`
	Encoding     string            `json:"proofEncoding"`
	Gnark        string            `json:"gnark"`
	Crypto       string            `json:"gnarkCrypto"`
	Go           string            `json:"go"`
	Solc         string            `json:"solc"`
	SolanaTools  string            `json:"solanaPlatformTools"`
	PublicInputs []string          `json:"publicInputs"`
	Commitments  int               `json:"commitments"`
	Files        map[string]string `json:"sha256"`
}

func ReadManifest(dir, pin string) (Manifest, error) {
	var m Manifest
	b, err := protocol.ReadFileBounded(filepath.Join(dir, "manifest.json"), 65536)
	if err != nil {
		return m, err
	}
	if fmt.Sprintf("%x", sha256.Sum256(b)) != pin {
		return m, fmt.Errorf("manifest digest mismatch")
	}
	if _, err = protocol.DecodeObject(b, &m); err != nil {
		return m, err
	}
	if m.Profile != statement.Profile || m.Encoding != "bn254-affine-be-384" || m.Gnark != "v0.16.5" || m.Crypto != "v0.22.1-0.20261109214502-1b28c4e97311" || m.Go != "go1.26.8" || m.Solc != "0.8.30+commit.73712a01" || m.SolanaTools != "v1.58" || len(m.PublicInputs) != 2 || m.PublicInputs[0] != "statementHashHi" || m.PublicInputs[1] != "statementHashLo" || m.Commitments != 1 {
		return m, fmt.Errorf("unsupported proof manifest")
	}
	for _, name := range []string{"observation.r1cs", "observation.pk", "observation.vk", "compact.key", "Verifier.sol", "PriceConsumer.sol", "evm.json", "verify.wasm", "wasm_exec.js", "consumer.so", "ceremony.json", "nitro-proof"} {
		if _, err := protocol.ParseHex32(m.Files[name], name); err != nil {
			return m, err
		}
	}
	return m, nil
}
func readPinned(dir, name, pin string, obj io.ReaderFrom) error {
	f, err := os.Open(filepath.Join(dir, name))
	if err != nil {
		return err
	}
	defer f.Close()
	h := sha256.New()
	size, err := io.Copy(h, f)
	if err != nil {
		return err
	}
	if fmt.Sprintf("%x", h.Sum(nil)) != pin {
		return fmt.Errorf("%s digest mismatch", name)
	}
	if _, err = f.Seek(0, 0); err != nil {
		return err
	}
	n, err := obj.ReadFrom(f)
	if err != nil {
		return err
	}
	if n != size {
		return fmt.Errorf("trailing data in %s", name)
	}
	return nil
}
func checkSystem(system *cs.R1CS) error {
	commitments, ok := system.GetCommitments().(constraint.Groth16Commitments)
	if !ok || len(commitments) != 1 || len(commitments[0].PublicAndCommitmentCommitted) != 0 || system.GetNbPublicVariables() != 3 {
		return fmt.Errorf("unsupported circuit inputs or commitments")
	}
	return nil
}
func LoadProver(dir, pin string) (*cs.R1CS, *g16.ProvingKey, error) {
	m, err := ReadManifest(dir, pin)
	if err != nil {
		return nil, nil, err
	}
	var system cs.R1CS
	if err := readPinned(dir, "observation.r1cs", m.Files["observation.r1cs"], &system); err != nil {
		return nil, nil, err
	}
	pk, err := loadProvingKey(dir, m, &system)
	return &system, pk, err
}

// MatchCompiledCircuit ensures the reviewed parameters correspond to the current Go source.
func MatchCompiledCircuit(dir, pin string, system *cs.R1CS) (*g16.ProvingKey, []byte, error) {
	m, err := ReadManifest(dir, pin)
	if err != nil {
		return nil, nil, err
	}
	digest := sha256.New()
	if _, err = system.WriteTo(digest); err != nil {
		return nil, nil, err
	}
	if fmt.Sprintf("%x", digest.Sum(nil)) != m.Files["observation.r1cs"] {
		return nil, nil, fmt.Errorf("compiled circuit digest mismatch")
	}
	pk, err := loadProvingKey(dir, m, system)
	if err != nil {
		return nil, nil, err
	}
	raw, err := protocol.ReadFileBounded(filepath.Join(dir, "observation.vk"), 65536)
	if err != nil {
		return nil, nil, err
	}
	if fmt.Sprintf("%x", sha256.Sum256(raw)) != m.Files["observation.vk"] {
		return nil, nil, fmt.Errorf("verification key digest mismatch")
	}
	return pk, raw, nil
}

func loadProvingKey(dir string, m Manifest, system *cs.R1CS) (*g16.ProvingKey, error) {
	if err := checkSystem(system); err != nil {
		return nil, err
	}
	var pk g16.ProvingKey
	if err := readPinned(dir, "observation.pk", m.Files["observation.pk"], &pk); err != nil {
		return nil, err
	}
	if len(pk.CommitmentKeys) != m.Commitments {
		return nil, fmt.Errorf("setup commitment count differs")
	}
	return &pk, nil
}
