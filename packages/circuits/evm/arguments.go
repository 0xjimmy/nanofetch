// Package evm encodes Ethereum ABI arguments for NanoFetch's unified-policy
// observation proofs and cacheable per-link Nitro chain proofs without external dependencies.
package evm

import (
	"encoding/binary"
	"fmt"
)

func putUint64Word(dst []byte, v uint64) {
	clear(dst[:32])
	binary.BigEndian.PutUint64(dst[24:32], v)
}

func paddedWordLen(n int) int {
	if n == 0 {
		return 0
	}
	return ((n + 31) / 32) * 32
}

func appendDynamicBytes(dst []byte, data []byte) []byte {
	var lenWord [32]byte
	putUint64Word(lenWord[:], uint64(len(data)))
	dst = append(dst, lenWord[:]...)
	dst = append(dst, data...)
	if rem := len(data) % 32; rem != 0 {
		var pad [32]byte
		dst = append(dst, pad[:32-rem]...)
	}
	return dst
}

// EncodeObservationArguments matches Solidity:
// abi.encode(bytes32 policyHash, bytes observationPayload, bytes proof, bytes32 leafBindingHash).
// Returns ABI argument bytes without a function selector.
func EncodeObservationArguments(policyHash [32]byte, observationPayload, proof []byte, leafBindingHash [32]byte) ([]byte, error) {
	if len(observationPayload) == 0 || len(proof) == 0 {
		return nil, fmt.Errorf("observationPayload and proof must be non-empty")
	}
	headLen := uint64(4 * 32)
	proofOffset := headLen + 32 + uint64(paddedWordLen(len(observationPayload)))
	total := int(proofOffset) + 32 + paddedWordLen(len(proof))

	out := make([]byte, headLen, total)
	copy(out[0:32], policyHash[:])
	putUint64Word(out[32:64], headLen)
	putUint64Word(out[64:96], proofOffset)
	copy(out[96:128], leafBindingHash[:])
	out = appendDynamicBytes(out, observationPayload)
	out = appendDynamicBytes(out, proof)
	return out, nil
}

// EncodeChainLinkArguments matches Solidity:
// abi.encode(bytes32 inStateHash, bytes32 outStateHash, bool isLeaf, uint64 validFromMs, uint64 validUntilMs, bytes linkProof).
// Returns ABI argument bytes without a function selector.
func EncodeChainLinkArguments(inStateHash, outStateHash [32]byte, isLeaf bool, validFromMs, validUntilMs uint64, linkProof []byte) ([]byte, error) {
	if len(linkProof) == 0 {
		return nil, fmt.Errorf("linkProof must be non-empty")
	}
	if isLeaf && validFromMs > validUntilMs {
		return nil, fmt.Errorf("validFromMs exceeds validUntilMs")
	}
	if !isLeaf && (validFromMs != 0 || validUntilMs != 0) {
		return nil, fmt.Errorf("non-leaf chain link must have zero validity bounds")
	}
	headLen := uint64(6 * 32)
	out := make([]byte, headLen, int(headLen)+32+paddedWordLen(len(linkProof)))
	copy(out[0:32], inStateHash[:])
	copy(out[32:64], outStateHash[:])
	if isLeaf {
		putUint64Word(out[64:96], 1)
	}
	putUint64Word(out[96:128], validFromMs)
	putUint64Word(out[128:160], validUntilMs)
	putUint64Word(out[160:192], headLen)
	out = appendDynamicBytes(out, linkProof)
	return out, nil
}
