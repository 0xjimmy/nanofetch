package release

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"github.com/0xjimmy/nanofetch/packages/circuits/proof"
	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
	"github.com/consensys/gnark-crypto/ecc"
	g16 "github.com/consensys/gnark/backend/groth16/bn254"
	mpc "github.com/consensys/gnark/backend/groth16/bn254/mpcsetup"
	cs "github.com/consensys/gnark/constraint/bn254"
)

type Contribution struct {
	File   string `json:"file"`
	SHA256 string `json:"sha256"`
}
type Transcript struct {
	Circuit      string         `json:"circuitSha256"`
	Ptau         *Contribution  `json:"ptau,omitempty"`
	Phase1Beacon string         `json:"phase1Beacon,omitempty"`
	Phase2Beacon string         `json:"phase2Beacon"`
	Phase1       []Contribution `json:"phase1,omitempty"`
	Phase2       []Contribution `json:"phase2"`
}

// Finalize authenticates the public transcripts, verifies every update in order,
// and derives keys for the exact R1CS named in the reviewed ceremony record.
func Finalize(dir, pin, dest string) error {
	var spec Transcript
	raw, err := protocol.ReadFileBounded(filepath.Join(dir, "ceremony.json"), 65536)
	if err != nil {
		return err
	}
	if fmt.Sprintf("%x", sha256.Sum256(raw)) != pin {
		return errors.New("ceremony record digest mismatch")
	}
	if _, err = protocol.DecodeObject(raw, &spec); err != nil {
		return err
	}
	if len(spec.Phase2) == 0 {
		return errors.New("missing phase two ceremony contributions")
	}
	hasPtau := spec.Ptau != nil
	hasPhase1 := len(spec.Phase1) > 0
	if hasPtau == hasPhase1 {
		return errors.New("ceremony must specify either ptau or phase1 contributions, not both")
	}
	second, err := protocol.ParseHex32(spec.Phase2Beacon, "phase two beacon")
	if err != nil {
		return err
	}
	if second == ([32]byte{}) {
		return errors.New("expected nonzero phase two beacon")
	}
	var first [32]byte
	if hasPhase1 {
		first, err = protocol.ParseHex32(spec.Phase1Beacon, "phase one beacon")
		if err != nil {
			return err
		}
		if first == ([32]byte{}) || first == second {
			return errors.New("expected distinct public beacons")
		}
	}
	var system cs.R1CS
	if err = readPinned(dir, "observation.r1cs", spec.Circuit, &system); err != nil {
		return err
	}
	if err = checkSystem(&system); err != nil {
		return err
	}
	read := func(item Contribution, dst io.ReaderFrom) error {
		if !filepath.IsLocal(item.File) || filepath.Base(item.File) != item.File {
			return errors.New("invalid contribution filename")
		}
		return readPinned(dir, item.File, item.SHA256, dst)
	}
	domainSize := ecc.NextPowerOfTwo(uint64(system.GetNbConstraints()))
	var commons mpc.SrsCommons
	if hasPtau {
		if !filepath.IsLocal(spec.Ptau.File) || filepath.Base(spec.Ptau.File) != spec.Ptau.File {
			return errors.New("invalid ptau filename")
		}
		commons, err = LoadPtauCommons(filepath.Join(dir, spec.Ptau.File), spec.Ptau.SHA256, domainSize)
		if err != nil {
			return err
		}
	} else {
		previous := mpc.NewPhase1(domainSize)
		for _, item := range spec.Phase1 {
			var next mpc.Phase1
			if err = read(item, &next); err != nil {
				return err
			}
			if err = previous.Verify(&next); err != nil {
				return err
			}
			previous = &next
		}
		commons = previous.Seal(first[:])
	}
	var initial mpc.Phase2
	evaluations := initial.Initialize(&system, &commons)
	last := &initial
	for _, item := range spec.Phase2 {
		var next mpc.Phase2
		if err = read(item, &next); err != nil {
			return err
		}
		if err = last.Verify(&next); err != nil {
			return err
		}
		last = &next
	}
	pk, vk := last.Seal(&commons, &evaluations, second[:])
	native, ok := pk.(*g16.ProvingKey)
	if !ok || len(native.CommitmentKeys) != 1 {
		return errors.New("incompatible proving key")
	}
	var encoded, contract, compact bytes.Buffer
	if _, err = vk.WriteTo(&encoded); err != nil {
		return err
	}
	key, err := proof.LoadKey(encoded.Bytes(), sha256.Sum256(encoded.Bytes()))
	if err != nil {
		return err
	}
	if err = key.Export(&contract, &compact); err != nil {
		return err
	}
	tmp, err := os.MkdirTemp(filepath.Dir(dest), ".setup-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	for name, data := range map[string][]byte{"ceremony.json": raw, "observation.vk": encoded.Bytes(), "Verifier.sol": contract.Bytes(), "compact.key": compact.Bytes()} {
		if err = os.WriteFile(filepath.Join(tmp, name), data, 0644); err != nil {
			return err
		}
	}
	f, err := os.Create(filepath.Join(tmp, "observation.pk"))
	if err != nil {
		return err
	}
	_, err = pk.WriteTo(f)
	ce := f.Close()
	if err != nil {
		return err
	}
	if ce != nil {
		return ce
	}
	return os.Rename(tmp, dest)
}
