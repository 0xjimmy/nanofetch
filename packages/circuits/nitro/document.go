// Package nitro checks the fixed Nitro ES384 profile used for registration.
package nitro

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/sha512"
	"encoding/binary"
	"fmt"
	"math/big"
)

const (
	MaxDocument = 16384
	MaxMessage  = 4591
	MaxCert     = 1024
	MaxBody     = 896
	MaxTime     = 1<<53 - 1
	MaxName     = 195
	// Sign1 protects exactly {1: -35}. The signature covers an empty external AAD.
	protected = "\x44\xa1\x01\x38\x22"
	SigPrefix = "\x84\x6aSignature1" + protected + "\x40\x59"
)

type Attestation struct {
	Message     []byte
	Signature   [96]byte
	TimestampMs uint64
	PCRs        [3][48]byte
	UserData    [32]byte
	RootHash    [32]byte
}

// A fixed grammar bounds nesting and requires each map key exactly once.
// A failed read leaves an empty cursor. No field can consume a partial value.
type cursor []byte

func (c *cursor) take(n int) []byte {
	if n > len(*c) {
		*c = nil
		return nil
	}
	b := (*c)[:n]
	*c = (*c)[n:]
	return b
}

func (c *cursor) match(s string) bool { return string(c.take(len(s))) == s }

func (c *cursor) moduleID() bool {
	header := c.take(1)
	if header == nil {
		return false
	}
	n := int(header[0]) - 0x60
	if n == 24 {
		size := c.take(1)
		if size == nil || size[0] < 24 {
			return false
		}
		n = int(size[0])
	} else if n < 1 || n > 23 {
		return false
	}
	return n <= 128 && ascii(c.take(n))
}

func ascii(b []byte) bool {
	if len(b) == 0 {
		return false
	}
	for _, x := range b {
		if x > 127 {
			return false
		}
	}
	return true
}

func (c *cursor) certificate() []byte {
	if !c.match("\x59") {
		return nil
	}
	raw := c.take(2)
	if raw == nil {
		return nil
	}
	n := int(binary.BigEndian.Uint16(raw))
	if n < 256 || n > MaxCert {
		return nil
	}
	return c.take(n)
}

// Read the original protected header and payload. Never decode and re-encode
// the payload for verification.
func envelope(raw []byte) (*Attestation, cursor, error) {
	if len(raw) == 0 || len(raw) > MaxDocument {
		return nil, nil, fmt.Errorf("invalid Nitro document size")
	}
	c := cursor(bytes.TrimPrefix(raw, []byte{0xd2}))
	if !c.match("\x84"+protected+"\xa0\x59") || len(c) < 2 {
		return nil, nil, fmt.Errorf("expected COSE_Sign1 with protected ES384 and empty unprotected map")
	}
	n := int(binary.BigEndian.Uint16(c))
	if n < 256 || len(SigPrefix)+2+n > MaxMessage || len(c) != 2+n+2+96 {
		return nil, nil, fmt.Errorf("invalid Nitro signed message length")
	}
	signed := c.take(2 + n)
	if !c.match("\x58\x60") {
		return nil, nil, fmt.Errorf("expected a 96-byte ES384 signature")
	}
	return &Attestation{Message: append([]byte(SigPrefix), signed...), Signature: [96]byte(c)}, signed[2:], nil
}

func (c *cursor) payload(a *Attestation) (chain [5][]byte, err error) {
	if !c.match("\xbf\x69module_id") || !c.moduleID() || !c.match("\x66digest\x66SHA384\x69timestamp\x1b") || len(*c) < 8 {
		return chain, fmt.Errorf("invalid Nitro payload header")
	}
	a.TimestampMs = binary.BigEndian.Uint64(c.take(8))
	if a.TimestampMs == 0 || a.TimestampMs > MaxTime {
		return chain, fmt.Errorf("invalid Nitro timestamp")
	}
	if !c.match("\x64pcrs\xb0") {
		return chain, fmt.Errorf("expected 16 PCRs")
	}
	for i := range 16 {
		if !c.match(string([]byte{byte(i), 0x58, 48})) || len(*c) < 48 {
			return chain, fmt.Errorf("invalid PCR%d", i)
		}
		raw := c.take(48)
		if i < len(a.PCRs) {
			a.PCRs[i] = [48]byte(raw)
			if a.PCRs[i] == ([48]byte{}) {
				return chain, fmt.Errorf("zero PCR%d", i)
			}
		}
	}
	if !c.match("\x6bcertificate") {
		return chain, fmt.Errorf("missing Nitro leaf")
	}
	chain[4] = c.certificate()
	if chain[4] == nil || !c.match("\x68cabundle\x84") {
		return chain, fmt.Errorf("invalid Nitro certificate or CA bundle")
	}
	for i := range 4 {
		chain[i] = c.certificate()
		if chain[i] == nil {
			return chain, fmt.Errorf("invalid Nitro CA %d", i)
		}
	}
	if !c.match("\x6apublic_key\xf6\x69user_data\x58\x20") || len(*c) < 32 {
		return chain, fmt.Errorf("expected null public key and 32-byte user data")
	}
	a.UserData = [32]byte(c.take(32))
	if !c.match("\x65nonce\x58\x20") || len(*c) != 33 || (*c)[32] != 0xff {
		return chain, fmt.Errorf("expected 32-byte nonce and end of Nitro map")
	}
	return chain, nil
}

// Verify checks the ordered path at the signed time and authenticates the
// original message. The caller must compare UserData with the boot digest.
func Verify(raw []byte) (*Attestation, error) {
	a, c, err := envelope(raw)
	if err != nil {
		return nil, err
	}
	chain, err := c.payload(a)
	if err != nil {
		return nil, err
	}
	parent, rootHash, err := Root()
	if err != nil {
		return nil, err
	}
	if !bytes.Equal(chain[0], parent.Raw) || !covers(parent, a.TimestampMs) {
		return nil, fmt.Errorf("wrong or expired Nitro root")
	}
	a.RootHash = rootHash
	for level, der := range chain[1:] {
		parent, err = certificate(der, parent, level, a.TimestampMs)
		if err != nil {
			return nil, fmt.Errorf("Nitro certificate %d: %w", level+1, err)
		}
	}
	digest := sha512.Sum384(a.Message)
	if !ecdsa.Verify(parent.PublicKey.(*ecdsa.PublicKey), digest[:], new(big.Int).SetBytes(a.Signature[:48]), new(big.Int).SetBytes(a.Signature[48:])) {
		return nil, fmt.Errorf("invalid Nitro signature")
	}
	return a, nil
}
