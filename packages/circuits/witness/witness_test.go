package witness

import (
	"encoding/hex"
	"encoding/json"
	"math/big"
	"os"
	"strings"
	"testing"

	"github.com/0xjimmy/nanofetch/packages/circuits/nitro"
	"github.com/0xjimmy/nanofetch/packages/circuits/statement"
)

func readJSON(t *testing.T, path string, dst any) {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(raw, dst); err != nil {
		t.Fatal(err)
	}
}

func TestBoot(t *testing.T) {
	var record struct{ Session struct{ PublicKey string } }
	readJSON(t, "../../../docs/examples/registration.json", &record)
	keyBytes, err := hex.DecodeString(strings.TrimPrefix(record.Session.PublicKey, "0x"))
	if err != nil {
		t.Fatal(err)
	}
	in := BootInput{PublicKey: keyBytes, TTLSeconds: 86400, MaxSessionTTLSeconds: 86400, ReleaseTag: [32]byte{1}, CaHash: [32]byte{2}}
	readJSON(t, "testdata/sydney.json", &in)
	att, err := nitro.Verify(in.AttestationDoc)
	if err != nil {
		t.Fatal(err)
	}
	key, err := statement.KeyHash(in.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	in.DeploymentID = statement.Deployment(in.ReleaseTag, att.RootHash, att.PCRs, in.CaHash)
	if _, _, err := Build(in); err == nil || err.Error() != "boot digest mismatch" {
		t.Fatalf("beta observation as boot evidence: %v", err)
	}
	for _, ttl := range []uint32{0, 86401} {
		bad := in
		bad.TTLSeconds = ttl
		if _, _, err := Build(bad); err == nil || err.Error() != "invalid session lifetime" {
			t.Fatalf("invalid TTL %d: %v", ttl, err)
		}
	}

	// Only the binding test uses synthetic user data. Build always checks the signature.
	att.UserData = statement.Boot(in.ReleaseTag, in.CaHash, key, in.TTLSeconds)
	w, s, err := bind(in, key, att)
	if err != nil {
		t.Fatal(err)
	}
	want := statement.SessionID(in.DeploymentID, key, att.TimestampMs, att.TimestampMs+86400000)
	limbs := statement.Limbs(want)
	if s.SessionID != want || s.IssuedAtMs != att.TimestampMs || s.ExpiresAtMs != att.TimestampMs+86400000 ||
		w.High.(*big.Int).Cmp(limbs[0]) != 0 || w.Low.(*big.Int).Cmp(limbs[1]) != 0 {
		t.Fatal("incorrect public session")
	}
	bad := in
	bad.DeploymentID[0] ^= 1
	if _, _, err := bind(bad, key, att); err == nil {
		t.Fatal("accepted untrusted deployment")
	}
	att.TimestampMs = statement.MaxTime - 86400000
	if _, _, err := bind(in, key, att); err != nil {
		t.Fatal(err)
	}
	att.TimestampMs++
	if _, _, err := bind(in, key, att); err == nil {
		t.Fatal("accepted unsafe expiry")
	}
}
