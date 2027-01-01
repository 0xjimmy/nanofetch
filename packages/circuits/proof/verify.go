// Package proof proves and verifies session registrations with BLS12-381 Groth16.
package proof

import (
	"github.com/0xjimmy/nanofetch/packages/circuits/compact"
	"github.com/0xjimmy/nanofetch/packages/circuits/statement"
	curve "github.com/consensys/gnark-crypto/ecc/bls12-381"
	"github.com/consensys/gnark-crypto/ecc/bls12-381/fr"
	"github.com/consensys/gnark/backend"
	"github.com/consensys/gnark/backend/groth16"
	g16 "github.com/consensys/gnark/backend/groth16/bls12-381"
	"golang.org/x/crypto/sha3"
)

// Verify checks a proof against a pinned key and an independently derived session ID.
func Verify(key groth16.VerifyingKey, sessionID [32]byte, raw []byte) error {
	vk, err := checkedKey(key)
	if err != nil {
		return err
	}
	return verify(vk, sessionID, raw)
}

func verify(vk *g16.VerifyingKey, sessionID [32]byte, raw []byte) error {
	p, err := compact.DecodeProof(raw)
	if err != nil {
		return err
	}
	proof := g16.Proof{
		Ar: p.Ar, Bs: p.Bs, Krs: p.Krs,
		Commitments: []curve.G1Affine{p.Commitment}, CommitmentPok: p.CommitmentPok,
	}
	// gnark appends the challenge after the two public limbs.
	var inputs [3]fr.Element
	for i, limb := range statement.Limbs(sessionID) {
		inputs[i].SetBigInt(limb)
	}
	return g16.Verify(&proof, vk, inputs[:2], backend.WithVerifierHashToFieldFunction(sha3.NewLegacyKeccak256()))
}
