package verifier

import (
	"encoding/json"
	"os"
	"testing"

	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
)

func TestExtractNitroPartsAndUnifiedPolicyHash(t *testing.T) {
	raw, err := os.ReadFile("../verify/testdata/nitro-v2.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture protocol.ObserveSuccess
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	root, rootHash, err := protocol.ParseAWSNitroRoot()
	if err != nil {
		t.Fatal(err)
	}
	att, err := protocol.VerifyAttestationDoc(fixture.AttestationDoc, root)
	if err != nil {
		t.Fatal(err)
	}
	parts, err := ExtractNitroParts(fixture.AttestationDoc)
	if err != nil {
		t.Fatal(err)
	}
	if len(parts.Certs) != 5 {
		t.Fatalf("expected 5 certs, got %d", len(parts.Certs))
	}
	if parts.RootHash != rootHash {
		t.Fatalf("root hash mismatch: got %x, want %x", parts.RootHash, rootHash)
	}
	if len(parts.SignedMessage) != 4485 {
		t.Fatalf("unexpected signed message length %d", len(parts.SignedMessage))
	}
	obsPayload, err := EncodeObservationPayload(att.TimestampMs, fixture.CanonicalPayload)
	if err != nil {
		t.Fatal(err)
	}
	if len(obsPayload) != 51+16 {
		t.Fatalf("expected 67-byte observation payload, got %d", len(obsPayload))
	}
	var ca, pol, req [32]byte
	copy(pol[:], fixture.CanonicalPayload[34:66])
	copy(req[:], fixture.CanonicalPayload[66:98])
	copy(ca[:], fixture.CanonicalPayload[98:130])
	h1 := UnifiedPolicyHash(protocol.ProtocolVersion, rootHash, att.PCRs, ca, pol, req)
	ca[0] ^= 1
	h2 := UnifiedPolicyHash(protocol.ProtocolVersion, rootHash, att.PCRs, ca, pol, req)
	if h1 == h2 {
		t.Fatal("unified policy hash did not change when CA hash changed")
	}
}
