package nitro

import (
	"bytes"
	"encoding/json"
	"os"
	"testing"

	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
)

func TestWitnessesFromHardware(t *testing.T) {
	fixture, err := os.ReadFile("../../../tee/verify/testdata/nitro-v2.json")
	if err != nil {
		t.Fatal(err)
	}
	var raw protocol.ObserveSuccess
	if err := json.Unmarshal(fixture, &raw); err != nil {
		t.Fatal(err)
	}
	var obsOut bytes.Buffer
	st, err := WriteObservationWitness(&obsOut, raw, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(obsOut.Bytes(), []byte("signed_message_len = 4485\n")) {
		t.Fatal("unexpected signed_message_len")
	}
	if len(st.ChainLinks) != 4 {
		t.Fatalf("expected 4 chain links, got %d", len(st.ChainLinks))
	}
	for i, link := range st.ChainLinks {
		var linkOut bytes.Buffer
		if err := WriteChainLinkWitness(&linkOut, link); err != nil {
			t.Fatalf("link %d witness: %v", i, err)
		}
		if i == 3 && !bytes.Contains(linkOut.Bytes(), []byte("is_leaf = true\n")) {
			t.Fatal("leaf link missing is_leaf = true")
		}
	}
	raw.CanonicalPayload[0] ^= 1
	obsOut.Reset()
	if _, err := WriteObservationWitness(&obsOut, raw, nil); err == nil || obsOut.Len() != 0 {
		t.Fatal("accepted unbound witness")
	}
}
