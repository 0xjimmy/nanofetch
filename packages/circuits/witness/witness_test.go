package witness_test

import (
	"bytes"
	"crypto/x509"
	"encoding/json"
	"github.com/0xjimmy/nanofetch/packages/circuits/relation"
	"github.com/0xjimmy/nanofetch/packages/circuits/witness"
	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
	"github.com/0xjimmy/nanofetch/packages/tee/verifier"
	"github.com/consensys/gnark-crypto/ecc"
	"github.com/consensys/gnark/std/math/uints"
	"github.com/consensys/gnark/test"
	"os"
	"path/filepath"
	"testing"
)

func TestHardware(t *testing.T) {
	paths, err := filepath.Glob("testdata/*.json")
	if err != nil || len(paths) != 5 {
		t.Fatal(paths, err)
	}
	paths = append(paths, "../../tee/verify/testdata/nitro-v2.json")
	for _, path := range paths {
		t.Run(filepath.Base(path), func(t *testing.T) {
			b, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			var raw protocol.ObserveSuccess
			if err = json.Unmarshal(b, &raw); err != nil {
				t.Fatal(err)
			}
			w, _, err := witness.Build(raw)
			if err != nil {
				t.Fatal(err)
			}
			if err := test.IsSolved(&relation.Circuit{}, w, ecc.BN254.ScalarField()); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestRejectModifiedWitness(t *testing.T) {
	rawBytes, err := os.ReadFile("testdata/hyperliquid-perp-btc-ask.json")
	if err != nil {
		t.Fatal(err)
	}
	var raw protocol.ObserveSuccess
	if err := json.Unmarshal(rawBytes, &raw); err != nil {
		t.Fatal(err)
	}
	original, _, err := witness.Build(raw)
	if err != nil {
		t.Fatal(err)
	}
	parts, err := verifier.ExtractNitroParts(raw.AttestationDoc)
	if err != nil {
		t.Fatal(err)
	}
	msg := parts.SignedMessage
	at := func(b []byte) int {
		i := bytes.Index(msg, b)
		if i < 0 {
			t.Fatal("missing fixture bytes")
		}
		return i
	}
	cert := parts.Certs[4]
	leaf, err := x509.ParseCertificate(cert)
	if err != nil {
		t.Fatal(err)
	}
	msgOffsets := map[string]int{"root": at(parts.Certs[0]) + 10, "issuer-name": at(cert) + bytes.Index(cert, leaf.RawIssuer) + 6, "public-key": at(cert) + bytes.Index(cert, leaf.RawSubjectPublicKeyInfo) + 30, "certificate-role": at(cert) + bytes.Index(cert, []byte{0x55, 0x1d, 19}) + 2, "validity": at(cert) + bytes.Index(cert, []byte(leaf.NotAfter.UTC().Format("060102150405Z"))), "algorithm": 15, "cbor-field": at([]byte("user_data")), "pcr-index": at([]byte{0xb0, 0, 0x58, 48}) + 1, "pcr-value": at([]byte{0xb0, 0, 0x58, 48}) + 4, "der-length": at(cert) + 2, "signed-time": at([]byte("timestamp")) + 14}
	bad := func(t *testing.T, w *relation.Circuit) {
		t.Helper()
		if err := test.IsSolved(&relation.Circuit{}, w, ecc.BN254.ScalarField()); err == nil {
			t.Fatal("accepted modified witness")
		}
	}
	flip := func(x uints.U8) uints.U8 { return uints.NewU8(x.Val.(uint8) ^ 1) }
	for label, i := range msgOffsets {
		t.Run(label, func(t *testing.T) { w := *original; w.Message[i] = flip(w.Message[i]); bad(t, &w) })
	}
	for label, i := range map[string]int{"feed": 2, "policy": 34, "request": 66, "ca": 98, "started": 137, "challenge": 147, "result": 181, "length": 180, "flag": 138, "payload-padding": 383} {
		t.Run(label, func(t *testing.T) { w := *original; w.Payload[i] = flip(w.Payload[i]); bad(t, &w) })
	}
	for _, label := range []string{"signature", "high", "low", "message-padding"} {
		t.Run(label, func(t *testing.T) {
			w := *original
			switch label {
			case "signature":
				w.Signature[0] = flip(w.Signature[0])
			case "high":
				w.High = 0
			case "low":
				w.Low = 0
			case "message-padding":
				w.Message[relation.MaxMessage-1] = uints.NewU8(1)
			}
			bad(t, &w)
		})
	}
}
