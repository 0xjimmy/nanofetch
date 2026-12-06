// Package witness prepares private inputs and the public envelope from Nitro evidence.
package witness

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"github.com/0xjimmy/nanofetch/packages/circuits/relation"
	"github.com/0xjimmy/nanofetch/packages/circuits/statement"
	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
	"github.com/0xjimmy/nanofetch/packages/tee/verifier"
	"github.com/consensys/gnark/std/math/uints"
)

func assign(dst []uints.U8, src []byte) {
	for i := range dst {
		var v byte
		if i < len(src) {
			v = src[i]
		}
		dst[i] = uints.NewU8(v)
	}
}
func Build(raw protocol.ObserveSuccess) (*relation.Circuit, *statement.Envelope, error) {
	if raw.EvidenceKind != protocol.EvidenceKind {
		return nil, nil, fmt.Errorf("unexpected Nitro evidence kind")
	}
	root, rootHash, err := protocol.ParseAWSNitroRoot()
	if err != nil {
		return nil, nil, err
	}
	att, err := protocol.VerifyAttestationDoc(raw.AttestationDoc, root)
	if err != nil {
		return nil, nil, err
	}
	p := raw.CanonicalPayload
	digest := protocol.ObservationDigest(p)
	if !bytes.Equal(att.UserData, digest[:]) {
		return nil, nil, fmt.Errorf("observation digest mismatch")
	}
	public, err := statement.FromCanonical(p, att.TimestampMs)
	if err != nil {
		return nil, nil, err
	}
	parts, err := verifier.ExtractNitroParts(raw.AttestationDoc)
	if err != nil {
		return nil, nil, err
	}
	if len(parts.SignedMessage) > relation.MaxMessage || len(parts.Certs) != 5 {
		return nil, nil, fmt.Errorf("unsupported Nitro document size or chain depth")
	}
	policy := verifier.UnifiedPolicyHash(binary.BigEndian.Uint16(p), rootHash, att.PCRs, [32]byte(p[98:130]), [32]byte(p[34:66]), [32]byte(p[66:98]))
	env := &statement.Envelope{EvidenceKind: statement.Kind, ProfileID: statement.Profile, Payload: public, ValidFrom: uint64(att.ValidFrom.UnixMilli()), ValidUntil: uint64(att.ValidUntil.UnixMilli())}
	h, err := statement.Digest(policy, [32]byte(p[2:34]), public, env.ValidFrom, env.ValidUntil)
	if err != nil {
		return nil, nil, err
	}
	limbs := statement.Limbs(h)
	w := &relation.Circuit{High: limbs[0], Low: limbs[1]}
	assign(w.Message[:], parts.SignedMessage)
	assign(w.Payload[:], p)
	assign(w.Signature[:48], parts.R[:])
	assign(w.Signature[48:], parts.S[:])
	return w, env, nil
}
