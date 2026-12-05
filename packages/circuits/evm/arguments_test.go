package evm

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"math/big"
	"os"
	"testing"

	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
)

func TestArgumentsMatchViemAndEthers(t *testing.T) {
	raw, err := os.ReadFile("../../tee/verify/testdata/nitro-v2.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture protocol.ObserveSuccess
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	inputs, err := ExpectedInputs(fixture)
	if err != nil {
		t.Fatal(err)
	}
	raw, err = os.ReadFile("../testdata/public-inputs.json")
	if err != nil {
		t.Fatal(err)
	}
	var vector []string
	if err := json.Unmarshal(raw, &vector); err != nil || len(vector) != len(inputs) {
		t.Fatalf("invalid public input vector: %v", err)
	}
	for i := range inputs {
		if got := inputs[i].String(); got != vector[i] {
			t.Fatalf("input %d: got %s, want %s", i, got, vector[i])
		}
	}
	// Synthetic proof bytes exercise dynamic lengths and padding. Digest
	// generated with viem encodeAbiParameters and ethers AbiCoder.encode.
	proof := []byte{0, 1, 255}
	encoded, err := EncodeArguments(fixture.CanonicalPayload, proof, inputs)
	if err != nil {
		t.Fatal(err)
	}
	if got := fmt.Sprintf("%x", sha256.Sum256(encoded)); got != "b390c6e01e37de0e63102326e7352458290b28052fb12a12c4790a1b19005f97" {
		t.Fatalf("encoded arguments digest %s", got)
	}
	for _, invalid := range []struct {
		index int
		value *big.Int
	}{
		{0, nil}, {1, big.NewInt(-1)}, {10, new(big.Int).Lsh(big.NewInt(1), 128)}, {11, new(big.Int).Lsh(big.NewInt(1), 64)},
	} {
		bad := inputs
		bad[invalid.index] = invalid.value
		if _, err := EncodeArguments(fixture.CanonicalPayload, proof, bad); err == nil {
			t.Fatalf("accepted invalid input %d", invalid.index)
		}
	}
	fixture.CanonicalPayload[0] ^= 1
	if _, err := ExpectedInputs(fixture); err == nil {
		t.Fatal("accepted changed observation")
	}
}
