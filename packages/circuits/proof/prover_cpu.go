//go:build !icicle

package proof

import (
	g16 "github.com/consensys/gnark/backend/groth16/bls12-381"
	"github.com/consensys/gnark/backend/witness"
)

type backendState struct{}

func (p *Prover) initBackend() error { return nil }

func (p *Prover) proveBackend(w witness.Witness) (*g16.Proof, error) {
	return g16.Prove(p.system, p.pk, w, proverOptions()...)
}

func (p *Prover) Close() {}
