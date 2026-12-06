// Package compact verifies the fixed consumer transcript with a 960-byte key.
package compact

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"math/big"

	curve "github.com/consensys/gnark-crypto/ecc/bn254"
	"github.com/consensys/gnark-crypto/ecc/bn254/fr"
	"golang.org/x/crypto/sha3"
)

type Key struct {
	alpha curve.G1Affine
	g2    [5]curve.G2Affine
	ic    [4]curve.G1Affine
}

var invalid = errors.New("invalid BN254 point or encoding")

func g1(raw []byte, p *curve.G1Affine) bool {
	n, err := p.SetBytes(raw)
	b := p.RawBytes()
	return err == nil && n == 64 && !p.IsInfinity() && bytes.Equal(raw, b[:])
}
func g2(raw []byte, p *curve.G2Affine) bool {
	n, err := p.SetBytes(raw)
	b := p.RawBytes()
	return err == nil && n == 128 && !p.IsInfinity() && bytes.Equal(raw, b[:])
}
func Load(raw []byte, pin [32]byte) (*Key, error) {
	var k Key
	if len(raw) != 960 || sha256.Sum256(raw) != pin || !g1(raw[:64], &k.alpha) {
		return nil, invalid
	}
	rest := raw[64:]
	for i := range k.g2 {
		if !g2(rest[:128], &k.g2[i]) {
			return nil, invalid
		}
		rest = rest[128:]
	}
	for i := range k.ic {
		if !g1(rest[:64], &k.ic[i]) {
			return nil, invalid
		}
		rest = rest[64:]
	}
	return &k, nil
}
func (k *Key) Verify(raw []byte, digest [32]byte) bool {
	var a, c, commitment, pok curve.G1Affine
	var b curve.G2Affine
	if len(raw) != 384 || !g1(raw[:64], &a) || !g2(raw[64:192], &b) || !g1(raw[192:256], &c) || !g1(raw[256:320], &commitment) || !g1(raw[320:], &pok) {
		return false
	}
	valid, err := curve.PairingCheck([]curve.G1Affine{commitment, pok}, []curve.G2Affine{k.g2[4], k.g2[3]})
	if err != nil || !valid {
		return false
	}
	h := sha3.NewLegacyKeccak256()
	h.Write(raw[256:320])
	scalar := new(big.Int).SetBytes(h.Sum(nil))
	scalar.Mod(scalar, fr.Modulus())
	inputs := [3]*big.Int{new(big.Int).SetBytes(digest[:16]), new(big.Int).SetBytes(digest[16:]), scalar}
	sum := k.ic[0]
	sum.Add(&sum, &commitment)
	for i, s := range inputs {
		var term curve.G1Affine
		term.ScalarMultiplication(&k.ic[i+1], s)
		sum.Add(&sum, &term)
	}
	valid, err = curve.PairingCheck([]curve.G1Affine{a, c, k.alpha, sum}, []curve.G2Affine{b, k.g2[2], k.g2[0], k.g2[1]})
	return err == nil && valid
}
