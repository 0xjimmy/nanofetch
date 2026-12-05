package evm

import (
	"bytes"
	"crypto/x509"
	"encoding/binary"
	"fmt"
	"math/big"

	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
	"github.com/0xjimmy/nanofetch/packages/tee/verifier"
)

// ChainLinkStatement holds one 1-signature nitro_chain link's public inputs.
type ChainLinkStatement struct {
	Link   verifier.ChainLink
	Inputs [7]*big.Int // [inHi, inLo, outHi, outLo, isLeaf, validFromMs, validUntilMs]
}

// ObservationStatement holds the authenticated commitments and public inputs
// for the cached nitro_chain links and per-request nitro_observation circuit.
type ObservationStatement struct {
	PolicyHash         [32]byte
	ResultHash         [32]byte
	LeafBindingHash    [32]byte
	RootHash           [32]byte
	RootStateHash      [32]byte
	ObservationPayload []byte
	ObservedAtMs       uint64
	ValidFromMs        uint64
	ValidUntilMs       uint64
	ChainLinks         []ChainLinkStatement
	ObservationInputs  [7]*big.Int
}

func limbs128(b [32]byte) (*big.Int, *big.Int) {
	return new(big.Int).SetBytes(b[:16]), new(big.Int).SetBytes(b[16:])
}

// ExpectedObservation derives the per-link chain statements and observation
// circuit statement from raw Nitro v2 evidence against trustedRoot (defaults
// to AWS Nitro Root-G1 when nil).
func ExpectedObservation(evidence protocol.ObserveSuccess, trustedRoot *x509.Certificate) (*ObservationStatement, error) {
	if evidence.EvidenceKind != protocol.EvidenceKind {
		return nil, fmt.Errorf("expected raw Nitro v2 evidence")
	}
	if trustedRoot == nil {
		var err error
		trustedRoot, _, err = protocol.ParseAWSNitroRoot()
		if err != nil {
			return nil, err
		}
	}
	att, err := protocol.VerifyAttestationDoc(evidence.AttestationDoc, trustedRoot)
	if err != nil {
		return nil, err
	}
	digest := protocol.ObservationDigest(evidence.CanonicalPayload)
	if !bytes.Equal(digest[:], att.UserData) {
		return nil, fmt.Errorf("payload digest differs from signed user_data")
	}
	if att.ValidFrom.UnixMilli() < 0 || att.ValidUntil.UnixMilli() < 0 {
		return nil, fmt.Errorf("certificate validity predates the Unix epoch")
	}
	parts, err := verifier.ExtractNitroParts(evidence.AttestationDoc)
	if err != nil {
		return nil, err
	}
	if len(parts.Certs) != 5 {
		return nil, fmt.Errorf("Nitro proof profile requires five certificates, got %d", len(parts.Certs))
	}
	links, err := verifier.BuildChainLinks(parts.Certs)
	if err != nil {
		return nil, err
	}
	if len(evidence.CanonicalPayload) < protocol.PayloadHeaderBytes {
		return nil, fmt.Errorf("canonical payload shorter than header")
	}
	version := binary.BigEndian.Uint16(evidence.CanonicalPayload[0:2])
	if version != protocol.ProtocolVersion {
		return nil, fmt.Errorf("unexpected canonical payload version %d", version)
	}
	var feedPolicyHash, requestHash, caBundleHash [32]byte
	copy(feedPolicyHash[:], evidence.CanonicalPayload[34:66])
	copy(requestHash[:], evidence.CanonicalPayload[66:98])
	copy(caBundleHash[:], evidence.CanonicalPayload[98:130])

	obsPayload, err := verifier.EncodeObservationPayload(att.TimestampMs, evidence.CanonicalPayload)
	if err != nil {
		return nil, err
	}
	policyHash := verifier.UnifiedPolicyHash(version, parts.RootHash, att.PCRs, caBundleHash, feedPolicyHash, requestHash)
	resultHash := verifier.ResultHash(obsPayload)
	validFromMs := uint64(att.ValidFrom.UnixMilli())
	validUntilMs := uint64(att.ValidUntil.UnixMilli())
	leaf := links[len(links)-1]
	if leaf.ValidFromMs != validFromMs || leaf.ValidUntilMs != validUntilMs {
		return nil, fmt.Errorf("proof chain validity differs from the native Nitro chain")
	}

	chainStmts := make([]ChainLinkStatement, len(links))
	for i, link := range links {
		inHi, inLo := limbs128(link.InStateHash)
		outHi, outLo := limbs128(link.OutStateHash)
		var isLeafInt int64
		if link.IsLeaf {
			isLeafInt = 1
		}
		chainStmts[i] = ChainLinkStatement{
			Link: link,
			Inputs: [7]*big.Int{
				inHi,
				inLo,
				outHi,
				outLo,
				big.NewInt(isLeafInt),
				new(big.Int).SetUint64(link.ValidFromMs),
				new(big.Int).SetUint64(link.ValidUntilMs),
			},
		}
	}

	pHi, pLo := limbs128(policyHash)
	rHi, rLo := limbs128(resultHash)
	bHi, bLo := limbs128(parts.LeafBindingHash)

	return &ObservationStatement{
		PolicyHash:         policyHash,
		ResultHash:         resultHash,
		LeafBindingHash:    parts.LeafBindingHash,
		RootHash:           parts.RootHash,
		RootStateHash:      links[0].InStateHash,
		ObservationPayload: obsPayload,
		ObservedAtMs:       att.TimestampMs,
		ValidFromMs:        validFromMs,
		ValidUntilMs:       validUntilMs,
		ChainLinks:         chainStmts,
		ObservationInputs: [7]*big.Int{
			pHi,
			pLo,
			rHi,
			rLo,
			bHi,
			bLo,
			new(big.Int).SetUint64(att.TimestampMs),
		},
	}, nil
}

// EncodePublicInputsBinary serializes field elements into Barretenberg's exact
// 32-byte big-endian binary format expected by `bb verify -i <file>`.
func EncodePublicInputsBinary(values []*big.Int, bitLimits []int) ([]byte, error) {
	if len(values) != len(bitLimits) {
		return nil, fmt.Errorf("public input length mismatch")
	}
	out := make([]byte, len(values)*32)
	for i, v := range values {
		if v == nil || v.Sign() < 0 || v.BitLen() > bitLimits[i] {
			return nil, fmt.Errorf("public input %d must be an unsigned %d-bit integer", i, bitLimits[i])
		}
		v.FillBytes(out[i*32 : (i+1)*32])
	}
	return out, nil
}
