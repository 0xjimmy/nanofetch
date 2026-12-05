package evm

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"math/big"
	"os"
	"testing"

	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
)

func TestExpectedObservationAndABIEncoding(t *testing.T) {
	raw, err := os.ReadFile("../../tee/verify/testdata/nitro-v2.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture protocol.ObserveSuccess
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	st, err := ExpectedObservation(fixture, nil)
	if err != nil {
		t.Fatal(err)
	}
	if st.ObservedAtMs != 1796434290163 || st.ValidFromMs != 1796434284000 || st.ValidUntilMs != 1796445087000 {
		t.Fatalf("unexpected timestamps: obs=%d from=%d until=%d", st.ObservedAtMs, st.ValidFromMs, st.ValidUntilMs)
	}
	if len(st.ChainLinks) != 4 {
		t.Fatalf("expected 4 chain links, got %d", len(st.ChainLinks))
	}
	for i := 1; i < len(st.ChainLinks); i++ {
		if st.ChainLinks[i].Link.InStateHash != st.ChainLinks[i-1].Link.OutStateHash {
			t.Fatalf("broken link state transition at %d", i)
		}
	}
	leafLink := st.ChainLinks[3].Link
	if !leafLink.IsLeaf || leafLink.OutStateHash != st.LeafBindingHash {
		t.Fatal("leaf link does not bind to leafBindingHash")
	}

	// Verify binary public input encoding matches Barretenberg 32-byte BE words.
	obsBin, err := EncodePublicInputsBinary(st.ObservationInputs[:], []int{128, 128, 128, 128, 128, 128, 64})
	if err != nil {
		t.Fatal(err)
	}
	if len(obsBin) != 7*32 {
		t.Fatalf("expected 224 bytes, got %d", len(obsBin))
	}
	if got := binary.BigEndian.Uint64(obsBin[6*32+24 : 7*32]); got != st.ObservedAtMs {
		t.Fatalf("encoded observedAtMs=%d, want %d", got, st.ObservedAtMs)
	}

	linkBin, err := EncodePublicInputsBinary(st.ChainLinks[3].Inputs[:], []int{128, 128, 128, 128, 1, 64, 64})
	if err != nil {
		t.Fatal(err)
	}
	if len(linkBin) != 7*32 {
		t.Fatalf("expected 224 bytes for chain link, got %d", len(linkBin))
	}

	// Verify observation ABI encoding: abi.encode(bytes32, bytes, bytes, bytes32).
	proof := []byte{0, 1, 255}
	encoded, err := EncodeObservationArguments(st.PolicyHash, st.ObservationPayload, proof, st.LeafBindingHash)
	if err != nil {
		t.Fatal(err)
	}
	if len(encoded) != 320 {
		t.Fatalf("expected 320 ABI bytes, got %d", len(encoded))
	}
	if !bytes.Equal(encoded[0:32], st.PolicyHash[:]) || !bytes.Equal(encoded[96:128], st.LeafBindingHash[:]) {
		t.Fatal("policyHash or leafBindingHash mismatch")
	}

	// Verify chain link ABI encoding: abi.encode(bytes32, bytes32, bool, uint64, uint64, bytes).
	linkEncoded, err := EncodeChainLinkArguments(leafLink.InStateHash, leafLink.OutStateHash, true, st.ValidFromMs, st.ValidUntilMs, proof)
	if err != nil {
		t.Fatal(err)
	}
	if len(linkEncoded) != 256 { // 6*32 head + 32 len + 32 padded proof
		t.Fatalf("expected 256 chain link ABI bytes, got %d", len(linkEncoded))
	}
	if binary.BigEndian.Uint64(linkEncoded[88:96]) != 1 ||
		binary.BigEndian.Uint64(linkEncoded[120:128]) != st.ValidFromMs ||
		binary.BigEndian.Uint64(linkEncoded[152:160]) != st.ValidUntilMs {
		t.Fatal("chain link ABI head mismatch")
	}

	// Negative checks
	if _, err := EncodePublicInputsBinary([]*big.Int{new(big.Int).Lsh(big.NewInt(1), 128)}, []int{128}); err == nil {
		t.Fatal("accepted 129-bit field element")
	}
	if _, err := EncodeChainLinkArguments(leafLink.InStateHash, leafLink.OutStateHash, false, 1, 2, proof); err == nil {
		t.Fatal("accepted non-zero validity on non-leaf link")
	}
	fixture.CanonicalPayload[0] ^= 1
	if _, err := ExpectedObservation(fixture, nil); err == nil {
		t.Fatal("accepted tampered observation")
	}
}
