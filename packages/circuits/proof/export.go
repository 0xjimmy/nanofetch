package proof

import (
	"io"

	curve "github.com/consensys/gnark-crypto/ecc/bn254"
	"github.com/consensys/gnark/backend/solidity"
	"golang.org/x/crypto/sha3"
)

// Export writes the two chain representations of the authenticated verification key.
func (k *Key) Export(contract, compact io.Writer) error {
	vk := &k.vk
	if err := vk.ExportSolidity(contract, solidity.WithHashToFieldFunction(sha3.NewLegacyKeccak256())); err != nil {
		return err
	}
	var beta, gamma, delta curve.G2Affine
	beta.Neg(&vk.G2.Beta)
	gamma.Neg(&vk.G2.Gamma)
	delta.Neg(&vk.G2.Delta)
	points := vk.G1.Alpha.RawBytes()
	out := append([]byte{}, points[:]...)
	for _, p := range []*curve.G2Affine{&beta, &gamma, &delta, &vk.CommitmentKeys[0].G, &vk.CommitmentKeys[0].GSigmaNeg} {
		b := p.RawBytes()
		out = append(out, b[:]...)
	}
	for _, p := range vk.G1.K {
		b := p.RawBytes()
		out = append(out, b[:]...)
	}
	_, err := compact.Write(out)
	return err
}
