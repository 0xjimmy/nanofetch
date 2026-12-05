// Package evm encodes the application arguments for a Nitro observation proof.
package evm

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"math/big"

	"github.com/ethereum/go-ethereum/accounts/abi"
)

//go:embed arguments.json
var schema []byte

// EncodeArguments uses the canonical v2 payload bytes and the native proof bytes.
// The first eleven values encode the observation digest and PCRs in 128-bit limbs.
// The last three values encode the observation time and certificate validity in milliseconds.
// The result is ABI argument data without a function selector. Encoding does not verify evidence.
func EncodeArguments(observation, proof []byte, publicInputs [14]*big.Int) ([]byte, error) {
	for i, v := range publicInputs {
		bits := 128
		if i >= 11 {
			bits = 64
		}
		if v == nil || v.Sign() < 0 || v.BitLen() > bits {
			return nil, fmt.Errorf("public input %d must be an unsigned %d-bit integer", i, bits)
		}
	}
	var args abi.Arguments
	if err := json.Unmarshal(schema, &args); err != nil {
		return nil, err
	}
	return args.Pack(observation, proof, publicInputs)
}
