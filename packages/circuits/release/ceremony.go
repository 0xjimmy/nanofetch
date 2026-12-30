package release

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/0xjimmy/nanofetch/packages/circuits/proof"
	"github.com/consensys/gnark-crypto/ecc"
	"github.com/consensys/gnark-crypto/ecc/bls12-381/fr"
	mpc "github.com/consensys/gnark/backend/groth16/bls12-381/mpcsetup"
	"github.com/consensys/gnark/constraint"
	cs "github.com/consensys/gnark/constraint/bls12-381"
	"github.com/go-json-experiment/json"
	"github.com/go-json-experiment/json/jsontext"
)

type Contribution struct {
	File   string `json:"file"`
	SHA256 string `json:"sha256"`
}

// Transcript pins the reviewed circuit and every update in order. A contributor
// receives the record through the previous update, before that phase's beacon.
type Transcript struct {
	Circuit        string         `json:"circuitSha256"`
	DomainSize     uint64         `json:"domainSize"`
	CommittedWires int            `json:"committedWires"`
	Filecoin       *Contribution  `json:"filecoin,omitempty"`
	Phase1         []Contribution `json:"phase1,omitempty"`
	Phase1Beacon   string         `json:"phase1Beacon,omitempty"`
	Phase2         []Contribution `json:"phase2,omitempty"`
	Phase2Beacon   string         `json:"phase2Beacon,omitempty"`
}

type ceremonyStep int

const (
	contributeFirst ceremonyStep = iota
	contributeSecond
	finalize
)

func digestBytes(s string) ([]byte, error) {
	b, err := hex.DecodeString(s)
	if err != nil || len(b) != sha256.Size || strings.ToLower(s) != s || [32]byte(b) == [32]byte{} {
		return nil, errors.New("expected 64 lowercase hex digits and a nonzero value")
	}
	return b, nil
}

func (t *Transcript) validate(step ceremonyStep) error {
	if _, err := digestBytes(t.Circuit); err != nil {
		return fmt.Errorf("circuit digest: %w", err)
	}
	if t.DomainSize < 2 || t.DomainSize > 1<<27 || t.DomainSize&(t.DomainSize-1) != 0 || t.CommittedWires <= 0 {
		return errors.New("invalid ceremony domain or committed wire count")
	}
	seen := map[string]bool{"ceremony.json": true, "registration.r1cs": true}
	check := func(item Contribution) error {
		if !filepath.IsLocal(item.File) || filepath.Base(item.File) != item.File || item.File == "." || seen[item.File] {
			return fmt.Errorf("invalid or repeated contribution filename %q", item.File)
		}
		if _, err := digestBytes(item.SHA256); err != nil {
			return fmt.Errorf("%s digest: %w", item.File, err)
		}
		seen[item.File] = true
		return nil
	}
	if t.Filecoin != nil {
		if err := check(*t.Filecoin); err != nil {
			return err
		}
		if t.Filecoin.SHA256 != challenge19SHA256 {
			return errors.New("expected the complete Filecoin challenge_19")
		}
	}
	for _, phase := range [][]Contribution{t.Phase1, t.Phase2} {
		for _, item := range phase {
			if err := check(item); err != nil {
				return err
			}
		}
	}
	if step == contributeFirst {
		if len(t.Phase2) != 0 || t.Phase1Beacon != "" || t.Phase2Beacon != "" {
			return errors.New("cannot contribute after phase one closed")
		}
		return nil
	}
	if t.Filecoin == nil && len(t.Phase1) == 0 {
		return errors.New("missing phase one contributions")
	}
	if _, err := digestBytes(t.Phase1Beacon); err != nil {
		return fmt.Errorf("phase one beacon: %w", err)
	}
	if step == contributeSecond {
		if t.Phase2Beacon != "" {
			return errors.New("cannot contribute after phase two closed")
		}
		return nil
	}
	if len(t.Phase2) == 0 {
		return errors.New("missing phase two contributions")
	}
	if _, err := digestBytes(t.Phase2Beacon); err != nil || t.Phase1Beacon == t.Phase2Beacon {
		return errors.New("expected distinct nonzero 32-byte public beacons")
	}
	return nil
}

func (t *Transcript) checkCircuit(s *cs.R1CS) error {
	if s.GnarkVersion != "0.16.5" || s.Type != constraint.SystemR1CS || s.ScalarField != fr.Modulus().Text(16) ||
		s.GetNbConstraints() < 2 || ecc.NextPowerOfTwo(uint64(s.GetNbConstraints())) != t.DomainSize ||
		!slices.Equal(s.Public, []string{"1", "High", "Low"}) {
		return errors.New("expected gnark v0.16.5 BLS12-381 registration R1CS with the reviewed domain")
	}
	c, ok := s.GetCommitments().(constraint.Groth16Commitments)
	if !ok || len(c) != 1 || len(c[0].PublicAndCommitmentCommitted) != 0 || c[0].NbPublicCommitted != 0 ||
		len(c[0].PrivateCommitted) != t.CommittedWires {
		return errors.New("registration commitment layout mismatch")
	}
	internal, secret, public := s.GetNbVariables()
	if c[0].CommitmentIndex < public+secret || c[0].CommitmentIndex >= internal+secret+public {
		return errors.New("invalid commitment index")
	}
	prev := public - 1
	for _, wire := range c[0].PrivateCommitted {
		if wire <= prev || wire >= c[0].CommitmentIndex {
			return errors.New("invalid committed wire order")
		}
		prev = wire
	}
	return nil
}

// ContributePhase1 verifies the pinned history before adding fresh randomness.
func ContributePhase1(dir, expectedSHA256, outFile string) error {
	return runCeremony(dir, expectedSHA256, outFile, contributeFirst)
}

// ContributePhase2 replays both phases and updates delta and the commitment key.
func ContributePhase2(dir, expectedSHA256, outFile string) error {
	return runCeremony(dir, expectedSHA256, outFile, contributeSecond)
}

// Finalize derives registration keys and publishes the complete directory atomically.
func Finalize(dir, expectedSHA256, outDir string) error {
	return runCeremony(dir, expectedSHA256, outDir, finalize)
}

func runCeremony(dir, pin, out string, step ceremonyStep) error {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer root.Close()
	record, err := ceremonyFile(root, "ceremony.json")
	if err != nil {
		return err
	}
	defer record.Close()
	const limit = 64 << 10
	raw, err := io.ReadAll(io.LimitReader(record, limit+1))
	if err != nil {
		return err
	}
	if len(raw) > limit || fmt.Sprintf("%x", sha256.Sum256(raw)) != pin {
		return errors.New("ceremony record size or digest mismatch")
	}
	// A null filecoin entry must not select a fresh phase one.
	dec := jsontext.NewDecoder(bytes.NewReader(raw))
	for {
		token, err := dec.ReadToken()
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
		if token.Kind() == 'n' {
			return errors.New("unexpected null in ceremony record")
		}
	}
	var t Transcript
	if err := json.Unmarshal(raw, &t, json.RejectUnknownMembers(true)); err != nil {
		return err
	}
	if err := t.validate(step); err != nil {
		return err
	}
	if _, err := os.Lstat(out); !errors.Is(err, os.ErrNotExist) {
		if err != nil {
			return err
		}
		return fmt.Errorf("output %s already exists", out)
	}

	var system cs.R1CS
	if err := readCeremonyFile(root, Contribution{"registration.r1cs", t.Circuit}, &system, checkR1CSHeader); err != nil {
		return err
	}
	if err := t.checkCircuit(&system); err != nil {
		return err
	}
	var first *mpc.Phase1
	if t.Filecoin != nil {
		first, err = importFilecoin(root, t.Filecoin.File, t.DomainSize)
		if err != nil {
			return err
		}
	} else {
		first = mpc.NewPhase1(t.DomainSize)
	}
	for _, item := range t.Phase1 {
		var next mpc.Phase1
		if err := readCeremonyFile(root, item, &next, phase1Layout(t.DomainSize)); err != nil {
			return err
		}
		if err := first.Verify(&next); err != nil {
			return fmt.Errorf("%s: %w", item.File, err)
		}
		first = &next
	}
	if step == contributeFirst {
		first.Contribute()
		return writeCeremonyFile(out, first.WriteTo)
	}
	beacon, _ := digestBytes(t.Phase1Beacon)
	commons := first.Seal(beacon)
	last := new(mpc.Phase2)
	evals := last.Initialize(&system, &commons)
	for _, item := range t.Phase2 {
		var next mpc.Phase2
		if err := readCeremonyFile(root, item, &next, phase2Layout(last)); err != nil {
			return err
		}
		if err := last.Verify(&next); err != nil {
			return fmt.Errorf("%s: %w", item.File, err)
		}
		last = &next
	}
	if step == contributeSecond {
		last.Contribute()
		return writeCeremonyFile(out, last.WriteTo)
	}
	beacon, _ = digestBytes(t.Phase2Beacon)
	pk, vk := last.Seal(&commons, &evals, beacon)
	if _, err := proof.NewProver(&system, pk, vk); err != nil {
		return err
	}

	tmp, err := os.MkdirTemp(filepath.Dir(out), ".setup-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	if err := os.WriteFile(filepath.Join(tmp, "ceremony.json"), raw, 0644); err != nil {
		return err
	}
	if err := copyCircuit(root, t.Circuit, tmp); err != nil {
		return err
	}
	if err := writeCeremonyFile(filepath.Join(tmp, "registration.pk"), pk.WriteTo); err != nil {
		return err
	}
	if err := writeCeremonyFile(filepath.Join(tmp, "registration.pk.raw"), pk.WriteRawTo); err != nil {
		return err
	}
	if err := writeCeremonyFile(filepath.Join(tmp, "registration.vk"), vk.WriteTo); err != nil {
		return err
	}
	if err := proof.Export(tmp, vk); err != nil {
		return err
	}
	return os.Rename(tmp, out)
}
