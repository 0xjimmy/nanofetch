// Package statement defines the public registration record and its digest layout.
package statement

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"math/big"
	"strings"

	bls "github.com/consensys/gnark-crypto/ecc/bls12-381"
	"github.com/consensys/gnark-crypto/ecc/bls12-381/fp"
	"github.com/go-json-experiment/json"
	"golang.org/x/crypto/sha3"
)

const (
	ProfileID     = "nitro-register-gnark-groth16-bls12-381-1"
	ProofEncoding = "bls12-381-gnark-solidity-576"
	MaxTime       = 1<<53 - 1
	ProofBytes    = 576
)

func digest(tag string, fields ...[]byte) (out [32]byte) {
	h := sha256.New()
	h.Write([]byte("nanofetch:" + tag + ":v1"))
	for _, field := range fields {
		h.Write(field)
	}
	h.Sum(out[:0])
	return
}

func Boot(tag, ca, key [32]byte, ttl uint32) [32]byte {
	var b [4]byte
	binary.BigEndian.PutUint32(b[:], ttl)
	return digest("boot", tag[:], ca[:], key[:], b[:])
}

func Deployment(tag, root [32]byte, pcrs [3][48]byte, ca [32]byte) [32]byte {
	return digest("deployment", tag[:], []byte{0, 1}, root[:], pcrs[0][:], pcrs[1][:], pcrs[2][:], ca[:])
}

func SessionID(deployment, key [32]byte, issued, expires uint64) [32]byte {
	var times [16]byte
	binary.BigEndian.PutUint64(times[:], issued)
	binary.BigEndian.PutUint64(times[8:], expires)
	return digest("register", deployment[:], key[:], times[:])
}

func Limbs(h [32]byte) [2]*big.Int {
	return [2]*big.Int{new(big.Int).SetBytes(h[:16]), new(big.Int).SetBytes(h[16:])}
}

// KeyHash accepts only uncompressed EIP-2537 G2 points in c0,c1 order.
func KeyHash(raw []byte) (out [32]byte, err error) {
	if len(raw) != 256 {
		return out, errors.New("invalid G2 length")
	}
	var p bls.G2Affine
	for i, field := range []*fp.Element{&p.X.A0, &p.X.A1, &p.Y.A0, &p.Y.A1} {
		b := raw[64*i : 64*i+64]
		if [16]byte(b) != ([16]byte{}) || field.SetBytesCanonical(b[16:]) != nil {
			return out, errors.New("invalid G2 coordinate")
		}
	}
	if p.IsInfinity() || !p.IsOnCurve() || !p.IsInSubGroup() {
		return out, errors.New("invalid session key")
	}
	h := sha3.NewLegacyKeccak256()
	h.Write(raw)
	h.Sum(out[:0])
	return out, nil
}

const (
	BLS   = "bls12381-g1-min-sig-v1"
	MLDSA = "ml-dsa-65-v1"
	Gnark = "gnark-groth16-bls12381-pedersen1-v1"
)

// BoundKeyHash checks the BLS mirror before binding the ordered V1 key set.
func BoundKeyHash(blsKey []byte, keys map[string]string) ([32]byte, error) {
	var out [32]byte
	invalid := errors.New("invalid session keys")
	if keys == nil {
		return KeyHash(blsKey)
	}
	if len(keys) == 0 || len(keys) > 2 {
		return out, invalid
	}
	if len(blsKey) != 0 {
		if keys[BLS] != Hex(blsKey) {
			return out, invalid
		}
		single, err := KeyHash(blsKey)
		if err != nil || len(keys) == 1 {
			return single, err
		}
	} else if len(keys) != 1 {
		return out, invalid
	}
	var ml [1952]byte
	if Decode(ml[:], keys[MLDSA]) != nil {
		return out, invalid
	}
	h := sha3.NewLegacyKeccak256()
	if len(keys) == 1 {
		h.Write(ml[:])
	} else {
		h.Write([]byte("nanofetch:keyset:v1"))
		for _, id := range []string{BLS, MLDSA} {
			leaf := sha3.NewLegacyKeccak256()
			leaf.Write([]byte("nanofetch:key:v1:" + id))
			if id == BLS {
				leaf.Write(blsKey)
			} else {
				leaf.Write(ml[:])
			}
			h.Write(leaf.Sum(nil))
		}
	}
	h.Sum(out[:0])
	return out, nil
}

type Session struct {
	PublicKeys                       map[string]string
	DeploymentID, KeyHash, SessionID [32]byte
	PublicKey, RegistrationProof     []byte
	IssuedAtMs, ExpiresAtMs          uint64
}

// Validate checks the public statement before proof verification.
func (s *Session) Validate(deployment [32]byte, capSeconds uint32) error {
	if deployment != s.DeploymentID || s.IssuedAtMs == 0 || s.ExpiresAtMs <= s.IssuedAtMs || s.ExpiresAtMs > MaxTime {
		return errors.New("invalid deployment or session times")
	}
	ms := s.ExpiresAtMs - s.IssuedAtMs
	if ms%1000 != 0 || ms > uint64(capSeconds)*1000 {
		return errors.New("invalid session lifetime")
	}
	key, err := BoundKeyHash(s.PublicKey, s.PublicKeys)
	if err != nil || key != s.KeyHash || SessionID(deployment, key, s.IssuedAtMs, s.ExpiresAtMs) != s.SessionID {
		return errors.New("invalid session binding")
	}
	if len(s.RegistrationProof) != ProofBytes {
		return errors.New("invalid proof length")
	}
	return nil
}

type record struct {
	PublicKeys         map[string]string `json:"publicKeys,omitempty"`
	RegistrationProofs map[string]string `json:"registrationProofs,omitempty"`
	DeploymentID       string            `json:"deploymentId"`
	KeyHash            string            `json:"keyHash"`
	PublicKey          string            `json:"publicKey,omitempty"`
	IssuedAtMs         uint64            `json:"issuedAtMs"`
	ExpiresAtMs        uint64            `json:"expiresAtMs"`
	RegistrationProof  string            `json:"registrationProof"`
}

func Hex(raw []byte) string { return "0x" + hex.EncodeToString(raw) }

func Decode(dst []byte, s string) error {
	if len(s) != 2+2*len(dst) || !strings.HasPrefix(s, "0x") || strings.ToLower(s) != s {
		return errors.New("invalid hex encoding")
	}
	_, err := hex.Decode(dst, []byte(s[2:]))
	return err
}

func (s Session) MarshalJSON() ([]byte, error) {
	r := record{DeploymentID: Hex(s.DeploymentID[:]), KeyHash: Hex(s.KeyHash[:]), PublicKeys: s.PublicKeys,
		IssuedAtMs: s.IssuedAtMs, ExpiresAtMs: s.ExpiresAtMs, RegistrationProof: Hex(s.RegistrationProof)}
	if len(s.PublicKey) > 0 {
		r.PublicKey = Hex(s.PublicKey)
	}
	if s.PublicKeys != nil {
		r.RegistrationProofs = map[string]string{Gnark: r.RegistrationProof}
	}
	return json.Marshal(r)
}

func (s *Session) UnmarshalJSON(data []byte) error {
	var r record
	if err := json.Unmarshal(data, &r, json.RejectUnknownMembers(true)); err != nil {
		return err
	}
	if r.PublicKey == "" {
		r.PublicKey = r.PublicKeys[BLS]
	}
	if r.RegistrationProof == "" {
		r.RegistrationProof = r.RegistrationProofs[Gnark]
	}
	if r.RegistrationProofs != nil && (len(r.RegistrationProofs) != 1 || r.RegistrationProofs[Gnark] != r.RegistrationProof) {
		return errors.New("conflicting registration proofs")
	}
	v := Session{IssuedAtMs: r.IssuedAtMs, ExpiresAtMs: r.ExpiresAtMs, PublicKeys: r.PublicKeys, RegistrationProof: make([]byte, ProofBytes)}
	if r.PublicKey != "" {
		v.PublicKey = make([]byte, 256)
		if Decode(v.PublicKey, r.PublicKey) != nil {
			return errors.New("invalid BLS key")
		}
	}
	if Decode(v.DeploymentID[:], r.DeploymentID) != nil || Decode(v.KeyHash[:], r.KeyHash) != nil || Decode(v.RegistrationProof, r.RegistrationProof) != nil {
		return errors.New("invalid session encoding")
	}
	v.SessionID = SessionID(v.DeploymentID, v.KeyHash, v.IssuedAtMs, v.ExpiresAtMs)
	*s = v
	return nil
}
