package nitro

import (
	"bytes"
	"encoding/json"
	"os"
	"testing"

	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
)

func TestWitnessFromHardware(t *testing.T) {
	fixture, err := os.ReadFile("../../../tee/verify/testdata/nitro-v2.json")
	if err != nil {
		t.Fatal(err)
	}
	var raw protocol.ObserveSuccess
	if err := json.Unmarshal(fixture, &raw); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if _, err := WriteWitness(&out, raw); err != nil {
		t.Fatal(err)
	}
	if !bytes.HasPrefix(out.Bytes(), []byte("length = 4485\n")) {
		t.Fatal("changed signed message size")
	}
	raw.CanonicalPayload[0] ^= 1
	out.Reset()
	if _, err := WriteWitness(&out, raw); err == nil || out.Len() != 0 {
		t.Fatal("accepted unbound witness")
	}
}
