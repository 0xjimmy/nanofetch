// Package proof authenticates one public observation under a consumer's pinned key.
package proof

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"github.com/0xjimmy/nanofetch/packages/circuits/statement"
	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
	"github.com/0xjimmy/nanofetch/packages/tee/verifier"
	curve "github.com/consensys/gnark-crypto/ecc/bn254"
	"github.com/consensys/gnark-crypto/ecc/bn254/fr"
	"github.com/consensys/gnark/backend"
	g16 "github.com/consensys/gnark/backend/groth16/bn254"
	"github.com/consensys/gnark/backend/solidity"
	"math"
	"time"
)

type Key struct{ vk g16.VerifyingKey }

func LoadKey(raw []byte, pin [32]byte) (*Key, error) {
	if len(raw) > 64<<10 || len(raw) == 0 || sha256.Sum256(raw) != pin {
		return nil, fmt.Errorf("verification key digest mismatch")
	}
	var k Key
	n, err := k.vk.ReadFrom(bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	if n != int64(len(raw)) || len(k.vk.G1.K) != 3+len(k.vk.CommitmentKeys) || len(k.vk.CommitmentKeys) != 1 || len(k.vk.PublicAndCommitmentCommitted) != 1 || len(k.vk.PublicAndCommitmentCommitted[0]) != 0 {
		return nil, fmt.Errorf("invalid verification key shape")
	}
	return &k, nil
}
func (k *Key) Check(encoded []byte, digest [32]byte) error {
	count := len(k.vk.CommitmentKeys)
	// The wire proof uses big-endian affine coordinates in the order of gnark's Solidity exporter.
	if count != 1 || len(encoded) != 384 {
		return fmt.Errorf("invalid proof size or commitment count")
	}
	// Prefer fixed-width decoders here. A point with a compression flag must never
	// shift the commitment-count field into attacker-controlled bytes.
	var proof g16.Proof
	proof.Commitments = make([]curve.G1Affine, 1)
	points := []struct {
		size  int
		point interface {
			SetBytes([]byte) (int, error)
			IsInfinity() bool
		}
	}{
		{64, &proof.Ar}, {128, &proof.Bs}, {64, &proof.Krs}, {64, &proof.Commitments[0]}, {64, &proof.CommitmentPok},
	}
	offset := 0
	for _, p := range points {
		n, err := p.point.SetBytes(encoded[offset : offset+p.size])
		if err != nil || n != p.size || p.point.IsInfinity() {
			return fmt.Errorf("invalid proof point")
		}
		offset += n
	}
	if !bytes.Equal(proof.MarshalSolidity(), encoded) {
		return fmt.Errorf("noncanonical proof encoding")
	}
	var inputs [2]fr.Element
	for i, limb := range statement.Limbs(digest) {
		inputs[i].SetBigInt(limb)
	}
	return g16.Verify(&proof, &k.vk, inputs[:], solidity.WithVerifierTargetSolidityVerifier(backend.GROTH16))
}
func (k *Key) Verify(e statement.Envelope, opts verifier.VerifyOptions) (*verifier.VerifiedSummary, error) {
	if e.EvidenceKind != statement.Kind || e.ProfileID != statement.Profile || e.ValidUntil > math.MaxInt64 {
		return nil, fmt.Errorf("invalid proof profile or bounds")
	}
	policy, ph, err := protocol.LoadAndHashPolicy(opts.RawPolicyJSON)
	if err != nil {
		return nil, err
	}
	request, err := protocol.ResolveRequest(policy)
	if err != nil {
		return nil, err
	}
	feed := protocol.ComputeFeedID(policy.Name)
	_, root, err := protocol.ParseAWSNitroRoot()
	if err != nil {
		return nil, err
	}
	for _, pcr := range opts.ExpectedPCRs {
		if pcr == ([48]byte{}) {
			return nil, fmt.Errorf("missing PCR pin")
		}
	}
	policyHash := verifier.UnifiedPolicyHash(protocol.ProtocolVersion, root, opts.ExpectedPCRs, opts.ExpectedCaHash, ph, request.RequestHash)
	digest, err := statement.Digest(policyHash, feed, e.Payload, e.ValidFrom, e.ValidUntil)
	if err != nil {
		return nil, err
	}
	if err = k.Check(e.Proof, digest); err != nil {
		return nil, err
	}
	canonical, err := statement.Canonical(e.Payload, protocol.PayloadHeader{Version: protocol.ProtocolVersion, FeedID: feed, PolicyHash: ph, RequestHash: request.RequestHash, CaBundleHash: opts.ExpectedCaHash, Challenge: opts.Challenge})
	if err != nil {
		return nil, err
	}
	return verifier.CheckPayload(opts, canonical, binary.BigEndian.Uint64(e.Payload[8:]), time.UnixMilli(int64(e.ValidFrom)), time.UnixMilli(int64(e.ValidUntil)))
}
