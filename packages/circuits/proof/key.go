package proof

import (
	"errors"

	curve "github.com/consensys/gnark-crypto/ecc/bls12-381"
	"github.com/consensys/gnark/backend/groth16"
	g16 "github.com/consensys/gnark/backend/groth16/bls12-381"
)

func checkedKey(key groth16.VerifyingKey) (*g16.VerifyingKey, error) {
	vk, ok := key.(*g16.VerifyingKey)
	if !ok || vk == nil || len(vk.G1.K) != 4 || len(vk.CommitmentKeys) != 1 ||
		len(vk.PublicAndCommitmentCommitted) != 1 || len(vk.PublicAndCommitmentCommitted[0]) != 0 {
		return nil, errors.New("expected BLS12-381 registration key with two inputs and one private commitment")
	}
	if vk.G1.Alpha.IsInfinity() || !vk.G1.Alpha.IsInSubGroup() {
		return nil, errors.New("invalid verification key alpha")
	}
	for i := range vk.G1.K {
		if vk.G1.K[i].IsInfinity() || !vk.G1.K[i].IsInSubGroup() {
			return nil, errors.New("invalid verification key coefficient")
		}
	}
	for _, p := range []*curve.G2Affine{&vk.G2.Beta, &vk.G2.Gamma, &vk.G2.Delta, &vk.CommitmentKeys[0].G, &vk.CommitmentKeys[0].GSigmaNeg} {
		if p.IsInfinity() || !p.IsInSubGroup() {
			return nil, errors.New("invalid verification key G2 point")
		}
	}
	// Rebuild cached values from the supplied points. ExportSolidity mutates its receiver.
	checked := *vk
	if err := checked.Precompute(); err != nil {
		return nil, err
	}
	return &checked, nil
}
