package proof

import (
	"errors"
	"fmt"

	"github.com/0xjimmy/nanofetch/packages/circuits/relation"
	"github.com/consensys/gnark-crypto/ecc"
	"github.com/consensys/gnark-crypto/ecc/bls12-381/fr"
	"github.com/consensys/gnark/backend"
	"github.com/consensys/gnark/backend/groth16"
	g16 "github.com/consensys/gnark/backend/groth16/bls12-381"
	"github.com/consensys/gnark/backend/witness"
	"github.com/consensys/gnark/constraint"
	cs "github.com/consensys/gnark/constraint/bls12-381"
	"github.com/consensys/gnark/frontend"
	"golang.org/x/crypto/sha3"
)

type Prover struct {
	backendState
	system *cs.R1CS
	pk     *g16.ProvingKey
	vk     *g16.VerifyingKey
}

// NewProver expects the circuit and keys authenticated by the release manifest.
func NewProver(system constraint.ConstraintSystem, proving groth16.ProvingKey, verifying groth16.VerifyingKey) (*Prover, error) {
	r, ok := system.(*cs.R1CS)
	if !ok || r == nil || r.GetNbPublicVariables() != 3 {
		return nil, errors.New("expected two public BLS12-381 limbs plus the constant wire")
	}
	commitments, ok := r.GetCommitments().(constraint.Groth16Commitments)
	if !ok || len(commitments) != 1 || commitments[0].NbPublicCommitted != 0 ||
		len(commitments[0].PublicAndCommitmentCommitted) != 0 || len(commitments[0].PrivateCommitted) == 0 {
		return nil, errors.New("expected one private Groth16 commitment")
	}
	vk, err := checkedKey(verifying)
	if err != nil {
		return nil, err
	}
	pk, ok := proving.(*g16.ProvingKey)
	if !ok || pk == nil || len(pk.CommitmentKeys) != 1 ||
		pk.Domain.Cardinality != ecc.NextPowerOfTwo(uint64(r.GetNbConstraints())) ||
		!pk.G1.Alpha.Equal(&vk.G1.Alpha) || !pk.G2.Beta.Equal(&vk.G2.Beta) || !pk.G2.Delta.Equal(&vk.G2.Delta) {
		return nil, errors.New("registration proving key mismatch")
	}
	n := len(commitments[0].PrivateCommitted)
	if len(pk.CommitmentKeys[0].Basis) != n || len(pk.CommitmentKeys[0].BasisExpSigma) != n {
		return nil, errors.New("registration commitment key mismatch")
	}
	p := &Prover{system: r, pk: pk, vk: vk}
	if err := p.initBackend(); err != nil {
		return nil, err
	}
	return p, nil
}

func proverOptions() []backend.ProverOption {
	return []backend.ProverOption{
		backend.WithStatisticalZeroKnowledge(),
		backend.WithProverHashToFieldFunction(sha3.NewLegacyKeccak256()),
	}
}

// Prove releases only proofs that verify after serialization.
func (p *Prover) Prove(assignment *relation.Circuit) ([]byte, error) {
	if assignment == nil {
		return nil, errors.New("missing registration witness")
	}
	w, err := frontend.NewWitness(assignment, ecc.BLS12_381.ScalarField())
	if err != nil {
		return nil, err
	}
	defer clear(w.Vector().(fr.Vector))
	return p.prove(w)
}

func (p *Prover) prove(w witness.Witness) ([]byte, error) {
	values := w.Vector().(fr.Vector)
	if len(values) != p.system.GetNbSecretVariables()+2 {
		return nil, errors.New("invalid registration witness size")
	}
	var id [32]byte
	for i := range 2 {
		b := values[i].Bytes()
		if [16]byte(b[:16]) != ([16]byte{}) {
			return nil, errors.New("session limb exceeds 128 bits")
		}
		copy(id[16*i:], b[16:])
	}
	proof, err := p.proveBackend(w)
	if err != nil {
		return nil, err
	}
	raw := proof.MarshalSolidity()
	if err := verify(p.vk, id, raw); err != nil {
		return nil, fmt.Errorf("local registration verification: %w", err)
	}
	return raw, nil
}
