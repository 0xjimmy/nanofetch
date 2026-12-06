package proof

import (
	"bytes"
	"github.com/0xjimmy/nanofetch/packages/circuits/statement"
	"github.com/0xjimmy/nanofetch/packages/circuits/witness"
	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
	"github.com/consensys/gnark-crypto/ecc"
	"github.com/consensys/gnark/backend"
	g16 "github.com/consensys/gnark/backend/groth16/bn254"
	"github.com/consensys/gnark/backend/solidity"
	cs "github.com/consensys/gnark/constraint/bn254"
	"github.com/consensys/gnark/frontend"
)

func Prove(system *cs.R1CS, key *g16.ProvingKey, raw protocol.ObserveSuccess) (*statement.Envelope, error) {
	assignment, e, err := witness.Build(raw)
	if err != nil {
		return nil, err
	}
	w, err := frontend.NewWitness(assignment, ecc.BN254.ScalarField())
	if err != nil {
		return nil, err
	}
	p, err := g16.Prove(system, key, w, solidity.WithProverTargetSolidityVerifier(backend.GROTH16))
	if err != nil {
		return nil, err
	}
	var encoded bytes.Buffer
	if _, err = p.WriteTo(&encoded); err != nil {
		return nil, err
	}
	e.Proof = encoded.Bytes()
	return e, nil
}
