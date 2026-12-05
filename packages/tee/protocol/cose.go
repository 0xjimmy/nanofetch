package protocol

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"crypto/sha512"
	"crypto/x509"
	"encoding/pem"
	"fmt"
	"math"
	"math/big"
	"time"

	"github.com/fxamacker/cbor/v2"
)

// AWSNitroRootPEM is the official AWS Nitro Enclaves Root-G1 CA certificate
// (SHA-256 of DER = 641a0321a3e244efe456463195d606317ed7cdcc3c1756e09893f3c68f79bb5b).
const AWSNitroRootPEM = `-----BEGIN CERTIFICATE-----
MIICETCCAZagAwIBAgIRAPkxdWgbkK/hHUbMtOTn+FYwCgYIKoZIzj0EAwMwSTEL
MAkGA1UEBhMCVVMxDzANBgNVBAoMBkFtYXpvbjEMMAoGA1UECwwDQVdTMRswGQYD
VQQDDBJhd3Mubml0cm8tZW5jbGF2ZXMwHhcNMTkxMDI4MTMyODA1WhcNNDkxMDI4
MTQyODA1WjBJMQswCQYDVQQGEwJVUzEPMA0GA1UECgwGQW1hem9uMQwwCgYDVQQL
DANBV1MxGzAZBgNVBAMMEmF3cy5uaXRyby1lbmNsYXZlczB2MBAGByqGSM49AgEG
BSuBBAAiA2IABPwCVOumCMHzaHDimtqQvkY4MpJzbolL//Zy2YlES1BR5TSksfbb
48C8WBoyt7F2Bw7eEtaaP+ohG2bnUs990d0JX28TcPQXCEPZ3BABIeTPYwEoCWZE
h8l5YoQwTcU/9KNCMEAwDwYDVR0TAQH/BAUwAwEB/zAdBgNVHQ4EFgQUkCW1DdkF
R+eWw5b6cp3PmanfS5YwDgYDVR0PAQH/BAQDAgGGMAoGCCqGSM49BAMDA2kAMGYC
MQCjfy+Rocm9Xue4YnwWmNJVA44fA0P5W2OpYow9OYCVRaEevL8uO1XYru5xtMPW
rfMCMQCi85sWBbJwKKXdS6BptQFuZbT73o/gBh1qUxl/nNr12UO8Yfwr6wPLb+6N
IwLz3/Y=
-----END CERTIFICATE-----`

func ParseAWSNitroRoot() (*x509.Certificate, [32]byte, error) {
	return ParseRootCertPEM([]byte(AWSNitroRootPEM))
}

func ParseRootCertPEM(raw []byte) (*x509.Certificate, [32]byte, error) {
	var zero [32]byte
	block, _ := pem.Decode(raw)
	if block == nil || block.Type != "CERTIFICATE" {
		return nil, zero, fmt.Errorf("invalid Nitro root certificate PEM")
	}
	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return nil, zero, fmt.Errorf("invalid Nitro root certificate DER: %w", err)
	}
	return cert, sha256.Sum256(cert.Raw), nil
}

type rawAttestationPayload struct {
	ModuleID    string            `cbor:"module_id"`
	Digest      string            `cbor:"digest"`
	Timestamp   uint64            `cbor:"timestamp"`
	PCRs        map[uint64][]byte `cbor:"pcrs"`
	Certificate []byte            `cbor:"certificate"`
	CABundle    [][]byte          `cbor:"cabundle"`
	PublicKey   []byte            `cbor:"public_key"`
	UserData    []byte            `cbor:"user_data"`
	Nonce       []byte            `cbor:"nonce"`
}

type VerifiedAttestation struct {
	TimestampMs uint64
	PCRs        [3][48]byte
	UserData    []byte
	Nonce       []byte
	ValidFrom   time.Time
	ValidUntil  time.Time
}

// VerifyAttestationDoc validates the chain at the signed time. Live consumers
// also check the chain validity interval against their own clock.
func VerifyAttestationDoc(coseBytes []byte, trustedRoot *x509.Certificate) (*VerifiedAttestation, error) {
	if trustedRoot == nil || len(coseBytes) == 0 || len(coseBytes) > MaxAttestationBytes {
		return nil, fmt.Errorf("invalid Nitro root or document size")
	}
	// Hardware emits an untagged array. COSE also permits the outer Sign1 tag.
	if coseBytes[0] == 0xd2 {
		coseBytes = coseBytes[1:]
	}
	options := cbor.DecOptions{
		DupMapKey:       cbor.DupMapKeyEnforcedAPF,
		IndefLength:     cbor.IndefLengthForbidden,
		TagsMd:          cbor.TagsForbidden,
		MaxNestedLevels: 8, MaxArrayElements: 32, MaxMapPairs: 32,
		FieldNameMatching: cbor.FieldNameMatchingCaseSensitive,
		ExtraReturnErrors: cbor.ExtraDecErrorUnknownField,
	}
	dm, err := options.DecMode()
	if err != nil {
		return nil, err
	}
	var arr []cbor.RawMessage
	if err := dm.Unmarshal(coseBytes, &arr); err != nil || len(arr) != 4 {
		return nil, fmt.Errorf("invalid COSE_Sign1 envelope")
	}
	var protected, payload, signature []byte
	if err := dm.Unmarshal(arr[0], &protected); err != nil {
		return nil, fmt.Errorf("invalid COSE protected header")
	}
	var alg map[int]int
	if err := dm.Unmarshal(protected, &alg); err != nil || len(alg) != 1 || alg[1] != -35 || !bytes.Equal(arr[1], []byte{0xa0}) {
		return nil, fmt.Errorf("expected only protected ES384 and empty unprotected headers")
	}
	if err := dm.Unmarshal(arr[2], &payload); err != nil {
		return nil, fmt.Errorf("invalid COSE payload")
	}
	if err := dm.Unmarshal(arr[3], &signature); err != nil || len(signature) != 96 {
		return nil, fmt.Errorf("invalid ES384 signature encoding")
	}
	// The NSM uses indefinite-length maps in the signed payload. Its signature
	// covers the original bytes. Keep the size, depth and duplicate-key checks.
	options.IndefLength = cbor.IndefLengthAllowed
	payloadMode, err := options.DecMode()
	if err != nil {
		return nil, err
	}
	var doc rawAttestationPayload
	if err := payloadMode.Unmarshal(payload, &doc); err != nil {
		return nil, fmt.Errorf("invalid Nitro document: %w", err)
	}
	if doc.ModuleID == "" || doc.Digest != "SHA384" || doc.Timestamp == 0 || doc.Timestamp > math.MaxInt64 ||
		len(doc.PCRs) < 3 || len(doc.CABundle) == 0 || len(doc.CABundle) > 16 ||
		len(doc.UserData) > 1024 || len(doc.PublicKey) > 0 || len(doc.Nonce) != 32 {
		return nil, fmt.Errorf("unexpected Nitro document fields")
	}
	att := &VerifiedAttestation{TimestampMs: doc.Timestamp, UserData: doc.UserData, Nonce: doc.Nonce}
	for i, raw := range doc.PCRs {
		if i > 31 || len(raw) != 48 {
			return nil, fmt.Errorf("invalid SHA384 PCR")
		}
	}
	for i := range att.PCRs {
		if raw := doc.PCRs[uint64(i)]; len(raw) == 48 {
			copy(att.PCRs[i][:], raw)
		}
		if att.PCRs[i] == ([48]byte{}) {
			return nil, fmt.Errorf("missing or debug PCR%d", i)
		}
	}

	leaf, err := x509.ParseCertificate(doc.Certificate)
	if err != nil || len(doc.Certificate) > 1024 || leaf.IsCA || leaf.KeyUsage&x509.KeyUsageDigitalSignature == 0 {
		return nil, fmt.Errorf("invalid Nitro signing certificate")
	}
	pub, ok := leaf.PublicKey.(*ecdsa.PublicKey)
	if !ok || pub.Curve != elliptic.P384() {
		return nil, fmt.Errorf("expected P-384 signing certificate")
	}
	roots := x509.NewCertPool()
	roots.AddCert(trustedRoot)
	intermediates := x509.NewCertPool()
	for i, der := range doc.CABundle {
		cert, err := x509.ParseCertificate(der)
		if err != nil || len(der) > 1024 || !cert.IsCA {
			return nil, fmt.Errorf("invalid Nitro CA certificate")
		}
		if i == 0 {
			if !trustedRoot.Equal(cert) {
				return nil, fmt.Errorf("Nitro root differs from trusted root")
			}
		} else {
			intermediates.AddCert(cert)
		}
	}
	chains, err := leaf.Verify(x509.VerifyOptions{
		Roots: roots, Intermediates: intermediates, CurrentTime: time.UnixMilli(int64(doc.Timestamp)),
		KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageAny},
	})
	if err != nil {
		return nil, fmt.Errorf("invalid Nitro certificate chain: %w", err)
	}
	att.ValidFrom, att.ValidUntil = leaf.NotBefore, leaf.NotAfter
	for _, cert := range chains[0] {
		if cert.NotBefore.After(att.ValidFrom) {
			att.ValidFrom = cert.NotBefore
		}
		if cert.NotAfter.Before(att.ValidUntil) {
			att.ValidUntil = cert.NotAfter
		}
	}
	// COSE signs the original protected and payload byte strings.
	message, err := cbor.Marshal([]any{"Signature1", protected, []byte{}, payload})
	if err != nil {
		return nil, err
	}
	sum := sha512.Sum384(message)
	if !ecdsa.Verify(pub, sum[:], new(big.Int).SetBytes(signature[:48]), new(big.Int).SetBytes(signature[48:])) {
		return nil, fmt.Errorf("invalid Nitro signature")
	}
	return att, nil
}
