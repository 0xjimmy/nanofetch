package nitro

import (
	"bytes"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func fixture(t *testing.T, path string) []byte {
	t.Helper()
	raw, err := os.ReadFile("../witness/testdata/" + path)
	if err != nil {
		t.Fatal(err)
	}
	var f struct{ AttestationDoc []byte }
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	return f.AttestationDoc
}

func TestHardware(t *testing.T) {
	paths, err := filepath.Glob("../witness/testdata/*.json")
	if err != nil || len(paths) == 0 {
		t.Fatal(paths, err)
	}
	for _, path := range paths {
		t.Run(filepath.Base(path), func(t *testing.T) {
			doc := fixture(t, filepath.Base(path))
			att, err := Verify(doc)
			if err != nil {
				t.Fatal(err)
			}
			if fmt.Sprintf("%x", att.RootHash) != "641a0321a3e244efe456463195d606317ed7cdcc3c1756e09893f3c68f79bb5b" {
				t.Fatal("wrong AWS root")
			}
		})
	}
}

func TestRejectMalformed(t *testing.T) {
	raw := fixture(t, "sydney.json")
	if _, err := Verify(append([]byte{0xd2}, raw...)); err != nil {
		t.Fatal(err)
	}
	for _, doc := range [][]byte{nil, raw[:len(raw)-1], append(bytes.Clone(raw), 0), make([]byte, MaxDocument+1)} {
		if _, err := Verify(doc); err == nil {
			t.Fatal("accepted incorrect document size")
		}
	}
	a, c, err := envelope(raw)
	if err != nil {
		t.Fatal(err)
	}
	chain, err := c.payload(a)
	if err != nil {
		t.Fatal(err)
	}
	at := func(b []byte) int {
		i := bytes.Index(raw, b)
		if i < 0 {
			t.Fatal("missing fixture bytes")
		}
		return i
	}
	pcr := at([]byte{0xb0, 0, 0x58, 48})
	for name, i := range map[string]int{
		"protected": 5, "unprotected": 6, "payload-size": 9, "digest": at([]byte("SHA384")),
		"timestamp": at([]byte("timestamp")) + 10, "pcr-count": pcr, "pcr-order": pcr + 1,
		"pcr-length": pcr + 3, "pcr": pcr + 4, "root": at(chain[0]) + 5,
		"ca-count": at([]byte("cabundle")) + 8, "leaf-der-length": at(chain[4]) + 2,
		"issuer": at(chain[4]) + 56, "leaf-key": at([]byte(P384SPKI)) + len(P384SPKI),
		"algorithm": at([]byte(ES384Algorithm)) + 11, "public-key": at([]byte("public_key")) + 10,
		"user-data": at([]byte("user_data")) + 11, "nonce-size": at([]byte("nonce")) + 6,
		"break": len(raw) - 99, "signature-length": len(raw) - 97, "signature": len(raw) - 1,
	} {
		t.Run(name, func(t *testing.T) {
			bad := bytes.Clone(raw)
			bad[i] ^= 1
			if _, err := Verify(bad); err == nil {
				t.Fatal("accepted modified document")
			}
		})
	}
	for level, der := range chain[1:] {
		cert, err := x509.ParseCertificate(der)
		if err != nil {
			t.Fatal(err)
		}
		parent, err := x509.ParseCertificate(chain[level])
		if err != nil {
			t.Fatal(err)
		}
		first, last := uint64(cert.NotBefore.UnixMilli()), uint64(cert.NotAfter.UnixMilli())
		for _, ms := range []uint64{first - 1, first, last, last + 1} {
			_, err := certificate(der, parent, level, ms)
			if (err == nil) != (ms >= first && ms <= last) {
				t.Fatalf("certificate %d at %d: %v", level, ms, err)
			}
		}
		bad := bytes.Clone(der)
		bad[len(bad)-1] ^= 1
		if _, err := certificate(bad, parent, level, a.TimestampMs); err == nil {
			t.Fatalf("accepted bad certificate %d signature", level)
		}
	}
}
