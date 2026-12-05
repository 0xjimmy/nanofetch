package protocol

import (
	"bytes"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/pem"
	"fmt"
	"regexp"
)

var (
	feedNameRE    = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{1,63}$`)
	fieldNameRE   = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,63}$`)
	hex64RE       = regexp.MustCompile(`^[0-9a-f]{64}$`)
	fixedBytesRE  = regexp.MustCompile(`^bytes([1-9]|[12][0-9]|3[0-2])$`)
	placeholderRE = regexp.MustCompile(`\{[A-Za-z_][A-Za-z0-9_]*\}`)
)

func SHA256Chunks(chunks ...[]byte) [32]byte {
	h := sha256.New()
	for _, c := range chunks {
		h.Write(c)
	}
	var out [32]byte
	copy(out[:], h.Sum(nil))
	return out
}

func ParseHex32(s string, label string) ([32]byte, error) {
	var out [32]byte
	if !hex64RE.MatchString(s) {
		return out, fmt.Errorf("%s must be 64 lowercase hex characters", label)
	}
	raw, err := hex.DecodeString(s)
	if err != nil || len(raw) != 32 {
		return out, fmt.Errorf("invalid %s hex", label)
	}
	copy(out[:], raw)
	return out, nil
}

func ComputeFeedID(name string) [32]byte {
	return SHA256Chunks([]byte("nanofetch:feed-id:v1"), []byte(name))
}

func ComputeCaBundleHash(rawPEM []byte) [32]byte {
	return sha256.Sum256(rawPEM)
}

// ParsePinnedCertPool hashes the exact PEM bytes and parses every CERTIFICATE block fail-closed.
func ParsePinnedCertPool(rawPEM []byte) (*x509.CertPool, [32]byte, int, error) {
	hash := ComputeCaBundleHash(rawPEM)
	if len(rawPEM) == 0 || len(rawPEM) > MaxCABundleBytes {
		return nil, hash, 0, NewStageError("input", "invalid_ca_bundle", "CA bundle size is outside the allowed range")
	}
	beginCount := bytes.Count(rawPEM, []byte("-----BEGIN "))
	endCount := bytes.Count(rawPEM, []byte("-----END "))
	certBeginCount := bytes.Count(rawPEM, []byte("-----BEGIN CERTIFICATE-----"))
	if beginCount == 0 || beginCount != endCount || certBeginCount != beginCount {
		return nil, hash, 0, NewStageError("input", "invalid_ca_bundle", "CA bundle has missing or non-certificate PEM blocks")
	}

	pool := x509.NewCertPool()
	rest := rawPEM
	count := 0
	for {
		var block *pem.Block
		block, rest = pem.Decode(rest)
		if block == nil {
			break
		}
		if block.Type != "CERTIFICATE" {
			return nil, hash, 0, NewStageError("input", "invalid_ca_bundle", "unexpected PEM block type")
		}
		cert, err := x509.ParseCertificate(block.Bytes)
		if err != nil {
			return nil, hash, 0, WrapStageError("input", "invalid_ca_bundle", "malformed X.509 certificate in CA bundle", err)
		}
		pool.AddCert(cert)
		count++
	}
	if count != certBeginCount || count == 0 {
		return nil, hash, 0, NewStageError("input", "invalid_ca_bundle", "corrupt PEM framing in CA bundle")
	}
	return pool, hash, count, nil
}

// ObservationDigest is the complete user_data of the final Nitro document.
func ObservationDigest(content []byte) [32]byte {
	return SHA256Chunks([]byte("nanofetch:observe:v2"), content)
}
