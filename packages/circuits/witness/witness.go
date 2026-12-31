// Package witness builds a registration witness from verified boot evidence.
package witness

import (
	"bytes"
	"errors"
	"maps"

	"github.com/0xjimmy/nanofetch/packages/circuits/nitro"
	"github.com/0xjimmy/nanofetch/packages/circuits/relation"
	"github.com/0xjimmy/nanofetch/packages/circuits/statement"
	"github.com/consensys/gnark/std/math/uints"
)

type BootInput struct {
	PublicKeys                       map[string]string
	AttestationDoc, PublicKey        []byte
	ReleaseTag, CaHash, DeploymentID [32]byte
	TTLSeconds, MaxSessionTTLSeconds uint32
}

func Build(in BootInput) (*relation.Circuit, *statement.Session, error) {
	if in.TTLSeconds == 0 || in.TTLSeconds > in.MaxSessionTTLSeconds {
		return nil, nil, errors.New("invalid session lifetime")
	}
	key, err := statement.BoundKeyHash(in.PublicKey, in.PublicKeys)
	if err != nil {
		return nil, nil, err
	}
	att, err := nitro.Verify(in.AttestationDoc)
	if err != nil {
		return nil, nil, err
	}
	return bind(in, key, att)
}

func bind(in BootInput, key [32]byte, att *nitro.Attestation) (*relation.Circuit, *statement.Session, error) {
	if statement.Boot(in.ReleaseTag, in.CaHash, key, in.TTLSeconds) != att.UserData {
		return nil, nil, errors.New("boot digest mismatch")
	}
	deployment := statement.Deployment(in.ReleaseTag, att.RootHash, att.PCRs, in.CaHash)
	if deployment != in.DeploymentID {
		return nil, nil, errors.New("deployment mismatch")
	}
	duration := uint64(in.TTLSeconds) * 1000
	if att.TimestampMs == 0 || att.TimestampMs > statement.MaxTime-duration {
		return nil, nil, errors.New("invalid session time")
	}
	s := &statement.Session{
		DeploymentID: deployment, KeyHash: key, PublicKey: bytes.Clone(in.PublicKey), PublicKeys: maps.Clone(in.PublicKeys),
		IssuedAtMs: att.TimestampMs, ExpiresAtMs: att.TimestampMs + duration,
	}
	s.SessionID = statement.SessionID(deployment, key, s.IssuedAtMs, s.ExpiresAtMs)
	limbs := statement.Limbs(s.SessionID)
	w := &relation.Circuit{
		High: limbs[0], Low: limbs[1], TTLSeconds: in.TTLSeconds,
		ReleaseTag: [32]uints.U8(uints.NewU8Array(in.ReleaseTag[:])),
		CaHash:     [32]uints.U8(uints.NewU8Array(in.CaHash[:])),
		KeyHash:    [32]uints.U8(uints.NewU8Array(key[:])),
		Signature:  [96]uints.U8(uints.NewU8Array(att.Signature[:])),
	}
	var padded [relation.MaxMessage]byte
	copy(padded[:], att.Message)
	copy(w.Message[:], uints.NewU8Array(padded[:]))
	return w, s, nil
}
