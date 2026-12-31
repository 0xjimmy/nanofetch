package statement

import (
	"bytes"
	"encoding/json"
	"os"
	"testing"
)

func TestRegistrationExample(t *testing.T) {
	var s Session
	raw, err := os.ReadFile("../testdata/vectors/session-valid.json")
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(raw, &s); err != nil {
		t.Fatal(err)
	}
	var pcrs [3][48]byte
	for i := range pcrs {
		pcrs[i] = [48]byte(bytes.Repeat([]byte{byte(i + 2)}, 48))
	}
	fill := func(b byte) [32]byte { return [32]byte(bytes.Repeat([]byte{b}, 32)) }
	if Deployment(fill(6), fill(1), pcrs, fill(5)) != s.DeploymentID {
		t.Fatal("deployment digest")
	}
	h := Boot(fill(6), fill(5), s.KeyHash, 86400)
	if Hex(h[:]) != "0x4de17213f17f94ce32151a7be163eabd8f06dc27541c1a2526c302ca1dafe614" {
		t.Fatal("boot digest")
	}
	if s.Validate(s.DeploymentID, 86399) == nil || s.Validate(fill(0), 86400) == nil {
		t.Fatal("accepted different deployment or lifetime cap")
	}
	for _, expiry := range []uint64{s.IssuedAtMs, s.IssuedAtMs + 1, MaxTime + 1} {
		changed := s
		changed.ExpiresAtMs = expiry
		changed.SessionID = SessionID(s.DeploymentID, s.KeyHash, s.IssuedAtMs, expiry)
		if changed.Validate(s.DeploymentID, 86400) == nil {
			t.Fatal("invalid expiry", expiry)
		}
	}
	for _, key := range [][]byte{s.PublicKey[:255], make([]byte, 256), bytes.Repeat([]byte{255}, 256), bytes.Clone(s.PublicKey)} {
		if bytes.Equal(key, s.PublicKey) {
			key[0] = 1
		}
		if _, err := KeyHash(key); err == nil {
			t.Fatal("invalid public key")
		}
	}
}

func TestDualSession(t *testing.T) {
	raw, err := os.ReadFile("../../tee/tests/vectors/dual-key-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	var vector struct {
		Session   map[string]any
		SessionID string
	}
	if err := json.Unmarshal(raw, &vector); err != nil {
		t.Fatal(err)
	}
	proof, err := os.ReadFile("../../contracts/testdata/dual/proof.bin")
	if err != nil {
		t.Fatal(err)
	}
	vector.Session["registrationProofs"] = map[string]string{Gnark: Hex(proof)}
	encoded, err := json.Marshal(vector.Session)
	if err != nil {
		t.Fatal(err)
	}
	var session Session
	for range 2 {
		if err := json.Unmarshal(encoded, &session); err != nil {
			t.Fatal(err)
		}
		if err := session.Validate(session.DeploymentID, 86400); err != nil {
			t.Fatal(err)
		}
		if Hex(session.SessionID[:]) != vector.SessionID {
			t.Fatal("wrong dual session ID")
		}
		encoded, err = json.Marshal(session)
		if err != nil {
			t.Fatal(err)
		}
	}
	session.PublicKeys[MLDSA] = Hex(make([]byte, 1952))
	if session.Validate(session.DeploymentID, 86400) == nil {
		t.Fatal("accepted changed ML-DSA key")
	}
	delete(session.PublicKeys, MLDSA)
	if session.Validate(session.DeploymentID, 86400) == nil {
		t.Fatal("accepted missing ML-DSA key")
	}
}
