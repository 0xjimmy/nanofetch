// Package compact verifies V1 registration proofs without the gnark backend.
package compact

import (
	"crypto/sha256"
	"errors"
	"math/big"

	curve "github.com/consensys/gnark-crypto/ecc/bls12-381"
	"github.com/consensys/gnark-crypto/ecc/bls12-381/fp"
	"github.com/consensys/gnark-crypto/ecc/bls12-381/fr"
	"golang.org/x/crypto/sha3"
)

const KeyBytes = 1440

type Key struct {
	alpha curve.G1Affine
	g2    [5]curve.G2Affine // -beta, -gamma, -delta, G, -sigma G
	ic    [4]curve.G1Affine
}

type Proof struct {
	Ar, Krs, Commitment, CommitmentPok curve.G1Affine
	Bs                                 curve.G2Affine
}

// SetBytes checks canonical coordinates, curve membership and subgroup.
// Reject compressed encodings and infinity even if gnark accepts them.
func g1(raw []byte, p *curve.G1Affine) bool {
	n, err := p.SetBytes(raw)
	return err == nil && n == 96 && !p.IsInfinity()
}

// DecodeProof requires exactly the five uncompressed MarshalSolidity points.
// Bs uses gnark's c1 || c0 order for both coordinates.
func DecodeProof(raw []byte) (Proof, error) {
	var p Proof
	if len(raw) != 576 {
		return Proof{}, errors.New("invalid registration proof length")
	}
	n, err := p.Bs.SetBytes(raw[96:288])
	if err != nil || n != 192 || p.Bs.IsInfinity() ||
		!g1(raw[:96], &p.Ar) || !g1(raw[288:384], &p.Krs) ||
		!g1(raw[384:480], &p.Commitment) || !g1(raw[480:], &p.CommitmentPok) {
		return Proof{}, errors.New("invalid registration proof point")
	}
	return p, nil
}

// Load checks the pinned SHA-256 digest and the unpadded c0 || c1 key.
func Load(raw []byte, pin [32]byte) (*Key, error) {
	var k Key
	if len(raw) != KeyBytes || sha256.Sum256(raw) != pin || !g1(raw[:96], &k.alpha) {
		return nil, errors.New("invalid compact key or pin")
	}
	raw = raw[96:]
	for i := range k.g2 {
		p := &k.g2[i]
		for _, f := range []*fp.Element{&p.X.A0, &p.X.A1, &p.Y.A0, &p.Y.A1} {
			if err := f.SetBytesCanonical(raw[:fp.Bytes]); err != nil {
				return nil, err
			}
			raw = raw[fp.Bytes:]
		}
		if p.IsInfinity() || !p.IsInSubGroup() {
			return nil, errors.New("invalid compact key G2 point")
		}
	}
	for i := range k.ic {
		if !g1(raw[:96], &k.ic[i]) {
			return nil, errors.New("invalid compact key coefficient")
		}
		raw = raw[96:]
	}
	return &k, nil
}

func (k *Key) Verify(raw []byte, sessionID [32]byte) bool {
	p, err := DecodeProof(raw)
	if err != nil || k == nil {
		return false
	}
	valid, err := curve.PairingCheck([]curve.G1Affine{p.Commitment, p.CommitmentPok}, []curve.G2Affine{k.g2[4], k.g2[3]})
	if err != nil || !valid {
		return false
	}
	h := sha3.NewLegacyKeccak256()
	h.Write(raw[384:480])
	var digest [32]byte
	h.Sum(digest[:0])
	var inputs [3]big.Int
	inputs[0].SetBytes(sessionID[:16])
	inputs[1].SetBytes(sessionID[16:])
	inputs[2].SetBytes(digest[:])
	inputs[2].Mod(&inputs[2], fr.Modulus())
	sum := k.ic[0]
	sum.Add(&sum, &p.Commitment)
	for i := range inputs {
		var term curve.G1Affine
		term.ScalarMultiplication(&k.ic[i+1], &inputs[i])
		sum.Add(&sum, &term)
	}
	valid, err = curve.PairingCheck([]curve.G1Affine{p.Ar, p.Krs, k.alpha, sum}, []curve.G2Affine{p.Bs, k.g2[2], k.g2[0], k.g2[1]})
	return err == nil && valid
}
