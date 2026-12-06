// Package statement defines the bytes a NanoFetch consumer authenticates.
package statement

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"math/big"
	"strconv"

	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
)

const (
	Kind            = "zk-nitro-v3"
	Profile         = "nitro-direct-gnark-groth16-bn254-1"
	MaxCanonical    = 384
	HeaderBytes     = 59
	ResultDomain    = "nanofetch:result:v3"
	StatementDomain = "nanofetch:stmt:v3"
)

type Envelope struct {
	EvidenceKind string `json:"evidenceKind"`
	ProfileID    string `json:"profileId"`
	Payload      []byte `json:"publicPayload"`
	ValidFrom    uint64 `json:"chainValidFromMs,string"`
	ValidUntil   uint64 `json:"chainValidUntilMs,string"`
	Proof        []byte `json:"proof"`
}

func FromCanonical(raw []byte, observed uint64) ([]byte, error) {
	if len(raw) < protocol.PayloadHeaderBytes || len(raw) > MaxCanonical || binary.BigEndian.Uint16(raw) != protocol.ProtocolVersion {
		return nil, fmt.Errorf("invalid canonical payload")
	}
	p := append([]byte{}, raw[130:138]...)
	p = binary.BigEndian.AppendUint64(p, observed)
	p = append(p, raw[138:]...)
	_, err := Decode(p)
	return p, err
}

// Decode returns the observation header fields carried by the public payload.
func Decode(p []byte) (protocol.PayloadHeader, error) {
	var h protocol.PayloadHeader
	if len(p) < HeaderBytes || len(p) > HeaderBytes+MaxCanonical-protocol.PayloadHeaderBytes {
		return h, fmt.Errorf("invalid public payload size")
	}
	h.StartedAtMs = binary.BigEndian.Uint64(p)
	observed := binary.BigEndian.Uint64(p[8:])
	h.HasSourceTime = p[16]
	h.SourceTimestampMs = binary.BigEndian.Uint64(p[17:])
	copy(h.Challenge[:], p[25:57])
	h.ResultLen = binary.BigEndian.Uint16(p[57:])
	if h.StartedAtMs == 0 || h.StartedAtMs > observed || h.HasSourceTime > 1 || (h.HasSourceTime == 0) != (h.SourceTimestampMs == 0) || h.Challenge == ([32]byte{}) || int(h.ResultLen) != len(p)-HeaderBytes {
		return h, fmt.Errorf("invalid public observation")
	}
	return h, nil
}

func Digest(policy, feed [32]byte, p []byte, from, until uint64) ([32]byte, error) {
	if _, err := Decode(p); err != nil {
		return [32]byte{}, err
	}
	observed := binary.BigEndian.Uint64(p[8:])
	if from == 0 || from > observed || until < observed {
		return [32]byte{}, fmt.Errorf("observation outside chain validity")
	}
	r := protocol.SHA256Chunks([]byte(ResultDomain), p)
	bounds := binary.BigEndian.AppendUint64(nil, from)
	bounds = binary.BigEndian.AppendUint64(bounds, until)
	return protocol.SHA256Chunks([]byte(StatementDomain), policy[:], feed[:], r[:], bounds), nil
}
func Limbs(h [32]byte) [2]*big.Int {
	return [2]*big.Int{new(big.Int).SetBytes(h[:16]), new(big.Int).SetBytes(h[16:])}
}

// Reconstruct the enclave bytes from independently trusted header fields.
func Canonical(p []byte, h protocol.PayloadHeader) ([]byte, error) {
	public, err := Decode(p)
	if err != nil {
		return nil, err
	}
	if !bytes.Equal(h.Challenge[:], public.Challenge[:]) {
		return nil, fmt.Errorf("unexpected challenge")
	}
	h.StartedAtMs = public.StartedAtMs
	h.HasSourceTime = public.HasSourceTime
	h.SourceTimestampMs = public.SourceTimestampMs
	return protocol.EncodeCanonicalPayload(h, p[HeaderBytes:])
}

func ParseEnvelope(raw []byte) (Envelope, error) {
	var e Envelope
	obj, err := protocol.DecodeObject(raw, &e)
	if err != nil {
		return e, err
	}
	if e.EvidenceKind != Kind || e.ProfileID != Profile || len(e.Proof) != 384 ||
		obj["chainValidFromMs"] != strconv.FormatUint(e.ValidFrom, 10) || obj["chainValidUntilMs"] != strconv.FormatUint(e.ValidUntil, 10) ||
		obj["publicPayload"] != base64.StdEncoding.EncodeToString(e.Payload) || obj["proof"] != base64.StdEncoding.EncodeToString(e.Proof) {
		return e, fmt.Errorf("invalid proof envelope")
	}
	_, err = Decode(e.Payload)
	return e, err
}
