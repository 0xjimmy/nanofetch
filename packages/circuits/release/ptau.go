package release

import (
	"bufio"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
	"github.com/consensys/gnark-crypto/ecc"
	"github.com/consensys/gnark-crypto/ecc/bn254"
	"github.com/consensys/gnark-crypto/ecc/bn254/fp"
	mpc "github.com/consensys/gnark/backend/groth16/bn254/mpcsetup"
	cs "github.com/consensys/gnark/constraint/bn254"
)

// BN254 base field modulus q in little-endian 64-bit limbs.
var bn254Modulus = [4]uint64{
	0x3c208c16d87cfd47,
	0x97816a916871ca8d,
	0xb85045b68181585d,
	0x30644e72e131a029,
}

func isCanonicalFp(limbs [4]uint64) bool {
	for i := 3; i >= 0; i-- {
		if limbs[i] < bn254Modulus[i] {
			return true
		}
		if limbs[i] > bn254Modulus[i] {
			return false
		}
	}
	return false
}

func readFpElement(buf []byte) (fp.Element, error) {
	var limbs [4]uint64
	limbs[0] = binary.LittleEndian.Uint64(buf[0:8])
	limbs[1] = binary.LittleEndian.Uint64(buf[8:16])
	limbs[2] = binary.LittleEndian.Uint64(buf[16:24])
	limbs[3] = binary.LittleEndian.Uint64(buf[24:32])
	if !isCanonicalFp(limbs) {
		return fp.Element{}, errors.New("non-canonical BN254 field element in ptau")
	}
	return fp.Element(limbs), nil
}

func readG1Points(r io.Reader, count int, totalSectionBytes uint64) ([]bn254.G1Affine, error) {
	needBytes := uint64(count) * 64
	if totalSectionBytes < needBytes {
		return nil, fmt.Errorf("ptau G1 section too short: have %d bytes, need %d", totalSectionBytes, needBytes)
	}
	points := make([]bn254.G1Affine, count)
	var raw [64]byte
	for i := range count {
		if _, err := io.ReadFull(r, raw[:]); err != nil {
			return nil, fmt.Errorf("read ptau G1 point %d: %w", i, err)
		}
		x, err := readFpElement(raw[0:32])
		if err != nil {
			return nil, fmt.Errorf("ptau G1[%d].X: %w", i, err)
		}
		y, err := readFpElement(raw[32:64])
		if err != nil {
			return nil, fmt.Errorf("ptau G1[%d].Y: %w", i, err)
		}
		p := bn254.G1Affine{X: x, Y: y}
		if !p.IsOnCurve() {
			return nil, fmt.Errorf("ptau G1[%d] is not on BN254 curve", i)
		}
		points[i] = p
	}
	if rem := totalSectionBytes - needBytes; rem > 0 {
		if _, err := io.CopyN(io.Discard, r, int64(rem)); err != nil {
			return nil, err
		}
	}
	return points, nil
}

func readG2Points(r io.Reader, count int, totalSectionBytes uint64) ([]bn254.G2Affine, error) {
	needBytes := uint64(count) * 128
	if totalSectionBytes < needBytes {
		return nil, fmt.Errorf("ptau G2 section too short: have %d bytes, need %d", totalSectionBytes, needBytes)
	}
	points := make([]bn254.G2Affine, count)
	var raw [128]byte
	for i := range count {
		if _, err := io.ReadFull(r, raw[:]); err != nil {
			return nil, fmt.Errorf("read ptau G2 point %d: %w", i, err)
		}
		xa0, err := readFpElement(raw[0:32])
		if err != nil {
			return nil, fmt.Errorf("ptau G2[%d].X.A0: %w", i, err)
		}
		xa1, err := readFpElement(raw[32:64])
		if err != nil {
			return nil, fmt.Errorf("ptau G2[%d].X.A1: %w", i, err)
		}
		ya0, err := readFpElement(raw[64:96])
		if err != nil {
			return nil, fmt.Errorf("ptau G2[%d].Y.A0: %w", i, err)
		}
		ya1, err := readFpElement(raw[96:128])
		if err != nil {
			return nil, fmt.Errorf("ptau G2[%d].Y.A1: %w", i, err)
		}
		p := bn254.G2Affine{
			X: bn254.E2{A0: xa0, A1: xa1},
			Y: bn254.E2{A0: ya0, A1: ya1},
		}
		if !p.IsOnCurve() {
			return nil, fmt.Errorf("ptau G2[%d] is not on BN254 twist", i)
		}
		points[i] = p
	}
	if rem := totalSectionBytes - needBytes; rem > 0 {
		if _, err := io.CopyN(io.Discard, r, int64(rem)); err != nil {
			return nil, err
		}
	}
	return points, nil
}

func checkPtauPairings(commons *mpc.SrsCommons) error {
	_, _, g1Gen, g2Gen := bn254.Generators()
	if !commons.G1.Tau[0].Equal(&g1Gen) {
		return errors.New("ptau tauG1[0] is not the BN254 G1 generator")
	}
	if !commons.G2.Tau[0].Equal(&g2Gen) {
		return errors.New("ptau tauG2[0] is not the BN254 G2 generator")
	}
	if !commons.G2.Beta.IsInSubGroup() {
		return errors.New("ptau betaG2 is not in prime subgroup")
	}
	if len(commons.G2.Tau) > 1 && !commons.G2.Tau[1].IsInSubGroup() {
		return errors.New("ptau tauG2[1] is not in prime subgroup")
	}
	var negG1 bn254.G1Affine
	negG1.Neg(&g1Gen)

	checkPair := func(a1 bn254.G1Affine, a2 bn254.G2Affine, b1 bn254.G1Affine, b2 bn254.G2Affine, label string) error {
		var negB1 bn254.G1Affine
		negB1.Neg(&b1)
		ok, err := bn254.PairingCheck([]bn254.G1Affine{a1, negB1}, []bn254.G2Affine{a2, b2})
		if err != nil || !ok {
			return fmt.Errorf("ptau pairing check failed (%s)", label)
		}
		return nil
	}

	if err := checkPair(commons.G1.BetaTau[0], g2Gen, g1Gen, commons.G2.Beta, "betaG1/betaG2"); err != nil {
		return err
	}
	if len(commons.G1.Tau) > 1 && len(commons.G2.Tau) > 1 {
		if err := checkPair(commons.G1.Tau[1], g2Gen, g1Gen, commons.G2.Tau[1], "tau1"); err != nil {
			return err
		}
		if err := checkPair(commons.G1.AlphaTau[1], g2Gen, commons.G1.AlphaTau[0], commons.G2.Tau[1], "alphaTau1"); err != nil {
			return err
		}
		if err := checkPair(commons.G1.BetaTau[1], g2Gen, commons.G1.BetaTau[0], commons.G2.Tau[1], "betaTau1"); err != nil {
			return err
		}
	}
	_ = negG1
	return nil
}

// LoadPtauCommons streams a SnarkJS / PSE / Hermez BN254 .ptau file, verifies its
// full SHA-256 digest and curve/pairing consistency, and returns gnark SrsCommons
// truncated to domainSize (a power of two).
func LoadPtauCommons(path string, expectedSHA256 string, domainSize uint64) (mpc.SrsCommons, error) {
	var zero mpc.SrsCommons
	if domainSize == 0 || domainSize&(domainSize-1) != 0 {
		return zero, fmt.Errorf("domainSize must be a power of two, got %d", domainSize)
	}
	wantPin, err := protocol.ParseHex32(expectedSHA256, "ptau sha256")
	if err != nil {
		return zero, err
	}
	f, err := os.Open(path)
	if err != nil {
		return zero, err
	}
	defer f.Close()

	hasher := sha256.New()
	r := bufio.NewReaderSize(io.TeeReader(f, hasher), 4<<20)

	var magic [4]byte
	if _, err := io.ReadFull(r, magic[:]); err != nil {
		return zero, fmt.Errorf("read ptau magic: %w", err)
	}
	if string(magic[:]) != "ptau" {
		return zero, fmt.Errorf("invalid ptau magic %q", string(magic[:]))
	}
	var header [8]byte
	if _, err := io.ReadFull(r, header[:]); err != nil {
		return zero, fmt.Errorf("read ptau header: %w", err)
	}
	version := binary.LittleEndian.Uint32(header[0:4])
	nSections := binary.LittleEndian.Uint32(header[4:8])
	if version != 1 || nSections < 6 || nSections > 64 {
		return zero, fmt.Errorf("unsupported ptau version=%d sections=%d", version, nSections)
	}

	var commons mpc.SrsCommons
	var seenHeader, seenTauG1, seenTauG2, seenAlphaG1, seenBetaG1, seenBetaG2 bool
	n := int(domainSize)

	for range nSections {
		var secHdr [12]byte
		if _, err := io.ReadFull(r, secHdr[:]); err != nil {
			return zero, fmt.Errorf("read ptau section header: %w", err)
		}
		secID := binary.LittleEndian.Uint32(secHdr[0:4])
		secLen := binary.LittleEndian.Uint64(secHdr[4:12])

		switch secID {
		case 1:
			if seenHeader || secLen != 44 {
				return zero, fmt.Errorf("unexpected ptau header section (len=%d)", secLen)
			}
			var sec [44]byte
			if _, err := io.ReadFull(r, sec[:]); err != nil {
				return zero, err
			}
			n8 := binary.LittleEndian.Uint32(sec[0:4])
			if n8 != 32 {
				return zero, fmt.Errorf("expected 32-byte BN254 prime in ptau, got n8=%d", n8)
			}
			var prime [4]uint64
			for j := range 4 {
				prime[j] = binary.LittleEndian.Uint64(sec[4+j*8 : 12+j*8])
			}
			if prime != bn254Modulus {
				return zero, errors.New("ptau prime does not match BN254 base field modulus")
			}
			power := binary.LittleEndian.Uint32(sec[36:40])
			if power > 28 || (uint64(1)<<power) < domainSize {
				return zero, fmt.Errorf("ptau power=%d cannot serve domain size %d", power, domainSize)
			}
			seenHeader = true
		case 2:
			if !seenHeader || seenTauG1 {
				return zero, errors.New("misplaced ptau tauG1 section")
			}
			pts, err := readG1Points(r, 2*n-1, secLen)
			if err != nil {
				return zero, err
			}
			commons.G1.Tau = pts
			seenTauG1 = true
		case 3:
			if !seenHeader || seenTauG2 {
				return zero, errors.New("misplaced ptau tauG2 section")
			}
			pts, err := readG2Points(r, n, secLen)
			if err != nil {
				return zero, err
			}
			commons.G2.Tau = pts
			seenTauG2 = true
		case 4:
			if !seenHeader || seenAlphaG1 {
				return zero, errors.New("misplaced ptau alphaTauG1 section")
			}
			pts, err := readG1Points(r, n, secLen)
			if err != nil {
				return zero, err
			}
			commons.G1.AlphaTau = pts
			seenAlphaG1 = true
		case 5:
			if !seenHeader || seenBetaG1 {
				return zero, errors.New("misplaced ptau betaTauG1 section")
			}
			pts, err := readG1Points(r, n, secLen)
			if err != nil {
				return zero, err
			}
			commons.G1.BetaTau = pts
			seenBetaG1 = true
		case 6:
			if !seenHeader || seenBetaG2 {
				return zero, errors.New("misplaced ptau betaG2 section")
			}
			pts, err := readG2Points(r, 1, secLen)
			if err != nil {
				return zero, err
			}
			commons.G2.Beta = pts[0]
			seenBetaG2 = true
		default:
			if _, err := io.CopyN(io.Discard, r, int64(secLen)); err != nil {
				return zero, fmt.Errorf("skip ptau section %d: %w", secID, err)
			}
		}
	}

	// Drain any trailing bytes so SHA-256 covers the entire file.
	if _, err := io.Copy(io.Discard, r); err != nil {
		return zero, err
	}
	var gotPin [32]byte
	copy(gotPin[:], hasher.Sum(nil))
	if gotPin != wantPin {
		return zero, fmt.Errorf("ptau sha256 mismatch: got %x, want %x", gotPin, wantPin)
	}
	if !seenHeader || !seenTauG1 || !seenTauG2 || !seenAlphaG1 || !seenBetaG1 || !seenBetaG2 {
		return zero, errors.New("ptau missing required Phase 1 sections")
	}
	if err := checkPtauPairings(&commons); err != nil {
		return zero, err
	}
	return commons, nil
}

// ContributePhase2 produces one Groth16 Phase 2 contribution on top of a verified
// public BN254 .ptau Phase 1 file (and optional previous Phase 2 contribution),
// writes it to outPath, and returns its SHA-256 hex digest.
func ContributePhase2(r1csPath, ptauPath, ptauSHA256, outPath, prevPhase2Path string) (string, error) {
	var system cs.R1CS
	rf, err := os.Open(r1csPath)
	if err != nil {
		return "", err
	}
	defer rf.Close()
	if _, err := system.ReadFrom(rf); err != nil {
		return "", fmt.Errorf("read r1cs: %w", err)
	}
	if err := checkSystem(&system); err != nil {
		return "", err
	}

	domainSize := ecc.NextPowerOfTwo(uint64(system.GetNbConstraints()))
	commons, err := LoadPtauCommons(ptauPath, ptauSHA256, domainSize)
	if err != nil {
		return "", err
	}

	var prev mpc.Phase2
	if prevPhase2Path == "" {
		prev.Initialize(&system, &commons)
	} else {
		pf, err := os.Open(prevPhase2Path)
		if err != nil {
			return "", err
		}
		_, err = prev.ReadFrom(pf)
		pf.Close()
		if err != nil {
			return "", fmt.Errorf("read previous phase2: %w", err)
		}
	}

	// Copy prev into next by round-tripping through a temporary buffer/file or
	// using Phase2.Contribute after keeping a copy for verification.
	if err := os.MkdirAll(filepath.Dir(outPath), 0755); err != nil {
		return "", err
	}
	tmpPath := outPath + ".tmp"
	out, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0644)
	if err != nil {
		return "", err
	}
	prev.Contribute()
	hasher := sha256.New()
	mw := io.MultiWriter(out, hasher)
	_, writeErr := prev.WriteTo(mw)
	closeErr := out.Close()
	if writeErr != nil {
		os.Remove(tmpPath)
		return "", writeErr
	}
	if closeErr != nil {
		os.Remove(tmpPath)
		return "", closeErr
	}
	if err := os.Rename(tmpPath, outPath); err != nil {
		os.Remove(tmpPath)
		return "", err
	}
	return hex.EncodeToString(hasher.Sum(nil)), nil
}
