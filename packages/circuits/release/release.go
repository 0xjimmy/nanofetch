// Package release authenticates the release manifest and the artifacts used by gnark.
package release

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	_ "embed"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sync"

	"github.com/0xjimmy/nanofetch/packages/circuits/nitro"
	"github.com/0xjimmy/nanofetch/packages/circuits/statement"
	"github.com/consensys/gnark-crypto/ecc"
	"github.com/consensys/gnark/backend/groth16"
	"github.com/consensys/gnark/constraint"
	"github.com/go-json-experiment/json"
	"github.com/go-json-experiment/json/jsontext"
	"github.com/santhosh-tekuri/jsonschema/v6"
)

//go:embed verifier-manifest.schema.json
var schemaBody []byte

var schema = sync.OnceValues(func() (*jsonschema.Schema, error) {
	v, err := jsonschema.UnmarshalJSON(bytes.NewReader(schemaBody))
	if err != nil {
		return nil, err
	}
	c := jsonschema.NewCompiler()
	const name = "https://nanofetch.dev/schemas/verifier-manifest.schema.json"
	if err := c.AddResource(name, v); err != nil {
		return nil, err
	}
	return c.Compile(name)
})

type ProofPins struct {
	Constraints int               `json:"constraints"`
	Toolchain   map[string]string `json:"toolchain"`
	Artifacts   map[string]string `json:"artifacts"`
}

func (m *Manifest) AcceptsKeys(keys map[string]string) bool {
	if len(m.Session.Suites) == 0 {
		return keys == nil || (len(keys) == 1 && keys[statement.BLS] != "")
	}
	if keys == nil {
		return len(m.Session.Suites) == 1 && m.Session.Suites[0].ID == statement.BLS
	}
	if len(keys) != len(m.Session.Suites) {
		return false
	}
	for _, suite := range m.Session.Suites {
		if keys[suite.ID] == "" {
			return false
		}
	}
	return true
}

// Manifest retains the fields needed by the prover after full schema validation.
type Manifest struct {
	Collector struct {
		ReleaseTag   string            `json:"releaseTag"`
		Root         string            `json:"rootDerSha256"`
		PCRs         map[string]string `json:"pcrs"`
		CaHash       string            `json:"caBundleSha256"`
		DeploymentID string            `json:"deploymentId"`
		MaxTTL       uint32            `json:"maxSessionTtlSeconds"`
	} `json:"collector"`
	Activation struct {
		From     uint64 `json:"activeFromMs"`
		Until    uint64 `json:"retireAtMs"`
		Distrust uint64 `json:"distrustFromMs"`
	} `json:"activation"`
	Offline struct {
		Keys []struct {
			Key string `json:"keyHash"`
		} `json:"revokedKeys"`
		Releases []struct {
			Tag string `json:"releaseTag"`
		} `json:"revokedReleases"`
	} `json:"offline"`
	Proof   ProofPins            `json:"proof"`
	Proofs  map[string]ProofPins `json:"proofs"`
	Session struct {
		Binding string `json:"keyBinding"`
		Suites  []struct {
			ID string `json:"id"`
		} `json:"sigSuites"`
	} `json:"session"`
	Consumers struct {
		Stellar []struct {
			Suite string `json:"sigSuite"`
		} `json:"stellar"`
	} `json:"consumers"`
	DeploymentID [32]byte `json:"-"`
}

func (m *Manifest) Active(ms uint64) bool {
	a := m.Activation
	return ms >= a.From && ms < a.Until && (a.Distrust == 0 || ms < a.Distrust)
}

func (m *Manifest) Revoked(key string) bool {
	for _, r := range m.Offline.Keys {
		if key == r.Key {
			return true
		}
	}
	return false
}

func (m *Manifest) validate() error {
	if m.Proofs != nil {
		m.Proof = m.Proofs[statement.Gnark]
	}
	for _, consumer := range m.Consumers.Stellar {
		pinned := len(m.Session.Suites) == 0 && consumer.Suite == statement.BLS
		for _, suite := range m.Session.Suites {
			pinned = pinned || suite.ID == consumer.Suite
		}
		if !pinned {
			return errors.New("unpinned Stellar suite")
		}
	}
	if m.Proof.Constraints <= 1<<21 {
		return errors.New("unexpected proving domain")
	}
	t := m.Proof.Toolchain
	if t["gnark"] != "v0.16.5" || t["gnarkCrypto"] != "v0.22.1-0.20261109214502-1b28c4e97311" || t["go"] != "go1.26.8" {
		return errors.New("unsupported proof toolchain")
	}
	if !m.Active(m.Activation.From) {
		return errors.New("invalid release interval")
	}
	c := m.Collector
	for _, r := range m.Offline.Releases {
		if r.Tag == c.ReleaseTag {
			return errors.New("revoked release")
		}
	}
	_, root, err := nitro.Root()
	if err != nil || c.Root != statement.Hex(root[:]) {
		return errors.New("unexpected Nitro root")
	}
	var tag, ca [32]byte
	var pcrs [3][48]byte
	if statement.Decode(tag[:], c.ReleaseTag) != nil || statement.Decode(ca[:], c.CaHash) != nil {
		return errors.New("invalid deployment pins")
	}
	for i, name := range []string{"pcr0", "pcr1", "pcr2"} {
		if statement.Decode(pcrs[i][:], c.PCRs[name]) != nil || pcrs[i] == ([48]byte{}) {
			return errors.New("invalid PCR")
		}
	}
	m.DeploymentID = statement.Deployment(tag, root, pcrs, ca)
	if c.DeploymentID != statement.Hex(m.DeploymentID[:]) {
		return errors.New("deployment digest mismatch")
	}
	return nil
}

// The deployment supplies a trusted digest after checking the detached signature.
// Keep the unsigned body separate so its digest never includes itself.
func ReadManifest(dir, pin string) (*Manifest, error) {
	f, err := os.Open(filepath.Join(dir, "manifest.json"))
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if pin == "" {
		return nil, errors.New("missing manifest digest")
	}
	return parseManifest(f, pin, nil)
}

// ExportManifest checks each supplied artifact pin before writing canonical bytes.
// The caller signs the exported body separately.
func ExportManifest(dir string, input io.Reader, output io.Writer) error {
	var canonical jsontext.Value
	m, err := parseManifest(input, "", &canonical)
	if err != nil {
		return err
	}
	if err = m.CheckFiles(dir); err != nil {
		return err
	}
	_, err = output.Write(canonical)
	return err
}

func parseManifest(f io.Reader, pin string, out *jsontext.Value) (*Manifest, error) {
	body, err := io.ReadAll(io.LimitReader(f, 65537))
	if err != nil || len(body) > 65536 {
		return nil, errors.New("cannot read bounded manifest")
	}
	var m Manifest
	if err := json.Unmarshal(body, &m); err != nil {
		return nil, err
	}
	canonical := jsontext.Value(body)
	if err := canonical.Canonicalize(); err != nil {
		return nil, err
	}
	sum := sha256.Sum256(canonical)
	if out != nil {
		*out = canonical
	} else if pin != statement.Hex(sum[:]) {
		return nil, errors.New("manifest digest mismatch")
	}
	s, err := schema()
	if err != nil {
		return nil, err
	}
	v, err := jsonschema.UnmarshalJSON(bytes.NewReader(canonical))
	if err != nil {
		return nil, err
	}
	if err = s.Validate(v); err != nil {
		return nil, err
	}
	if err = m.validate(); err != nil {
		return nil, err
	}
	return &m, nil
}

func readPinned(dir, name, pin string, read func(io.Reader) (int64, error)) error {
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
	if statement.Hex(h.Sum(nil)) != pin {
		return fmt.Errorf("%s digest mismatch", name)
	}
	if read == nil {
		return nil
	}
	if _, err = f.Seek(0, 0); err != nil {
		return err
	}
	h.Reset()
	n, err := read(io.TeeReader(bufio.NewReaderSize(f, 4<<20), h))
	if err != nil {
		return err
	}
	if n != size || statement.Hex(h.Sum(nil)) != pin {
		return fmt.Errorf("trailing or changed data in %s", name)
	}
	return nil
}

func (m *Manifest) CheckFiles(dir string) error {
	for name, pin := range m.Proof.Artifacts {
		if err := readPinned(dir, name, pin, nil); err != nil {
			return err
		}
	}
	return nil
}

func (m *Manifest) LoadVK(dir string) (groth16.VerifyingKey, error) {
	vk := groth16.NewVerifyingKey(ecc.BLS12_381)
	return vk, readPinned(dir, "registration.vk", m.Proof.Artifacts["registration.vk"], vk.ReadFrom)
}

func (m *Manifest) LoadProver(dir string) (constraint.ConstraintSystem, groth16.ProvingKey, error) {
	system := groth16.NewCS(ecc.BLS12_381)
	pins := m.Proof.Artifacts
	if err := readPinned(dir, "registration.r1cs", pins["registration.r1cs"], system.ReadFrom); err != nil {
		return nil, nil, err
	}
	if system.GetNbConstraints() != m.Proof.Constraints {
		return nil, nil, errors.New("circuit size mismatch")
	}
	pk := groth16.NewProvingKey(ecc.BLS12_381)
	name, read := "registration.pk", pk.ReadFrom
	// Only the separately pinned raw key can skip subgroup checks.
	if pins["registration.pk.raw"] != "" {
		name, read = "registration.pk.raw", pk.UnsafeReadFrom
	}
	if err := readPinned(dir, name, pins[name], read); err != nil {
		return nil, nil, err
	}
	return system, pk, nil
}
