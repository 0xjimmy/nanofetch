// Package verifier verifies raw Nitro v2 observations, extracts COSE/X.509
// witness parts, and computes unified policy and result commitments shared with
// the Noir circuits.
package verifier

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"crypto/x509"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
	"github.com/fxamacker/cbor/v2"
)

type VerifyOptions struct {
	Response                                       protocol.ObserveSuccess
	RawPolicyJSON                                  []byte
	ExpectedCaHash                                 [32]byte
	NitroRootCert                                  *x509.Certificate
	ExpectedPCRs                                   [3][48]byte
	Challenge                                      [32]byte
	NowMs, MaxAgeMs, MaxSkewMs                     uint64
	CAActiveFromMs, CARetireAtMs, CADistrustFromMs uint64
	Historical                                     bool
}

type VerifiedSummary struct {
	Verified          bool           `json:"verified"`
	Feed              string         `json:"feed"`
	FeedID            string         `json:"feedId"`
	PolicyHash        string         `json:"policyHash"`
	RequestHash       string         `json:"requestHash"`
	CaBundleHash      string         `json:"caBundleHash"`
	StartedAtMs       uint64         `json:"startedAtMs"`
	ObservedAtMs      uint64         `json:"observedAtMs"`
	SourceTimestampMs uint64         `json:"sourceTimestampMs,omitempty"`
	Challenge         string         `json:"challenge"`
	Decoded           map[string]any `json:"decoded"`
}

func VerifyObservation(opts VerifyOptions) (*VerifiedSummary, error) {
	e := opts.Response
	if e.EvidenceKind != protocol.EvidenceKind || len(e.CanonicalPayload) > protocol.PayloadHeaderBytes+math.MaxUint16 {
		return nil, fmt.Errorf("unexpected evidence format or payload size")
	}
	att, err := protocol.VerifyAttestationDoc(e.AttestationDoc, opts.NitroRootCert)
	if err != nil {
		return nil, err
	}
	if att.PCRs != opts.ExpectedPCRs {
		return nil, fmt.Errorf("Nitro measurements differ from trusted release")
	}
	digest := protocol.ObservationDigest(e.CanonicalPayload)
	if !bytes.Equal(att.UserData, digest[:]) {
		return nil, fmt.Errorf("Nitro document does not bind this observation")
	}

	return CheckPayload(opts, e.CanonicalPayload, att.TimestampMs, att.ValidFrom, att.ValidUntil)
}

// CheckPayload applies consumer policy after the caller authenticates the payload and bounds.
func CheckPayload(opts VerifyOptions, canonical []byte, observed uint64, from, until time.Time) (*VerifiedSummary, error) {
	if t := time.UnixMilli(int64(observed)); observed > math.MaxInt64 || t.Before(from) || t.After(until) {
		return nil, fmt.Errorf("observation falls outside chain validity")
	}
	policy, policyHash, err := protocol.LoadAndHashPolicy(opts.RawPolicyJSON)
	if err != nil {
		return nil, err
	}
	req, err := protocol.ResolveRequest(policy)
	if err != nil {
		return nil, err
	}
	h, decoded, err := protocol.DecodeCanonicalPayload(canonical, policy.Output)
	if err != nil {
		return nil, err
	}
	if h.FeedID != protocol.ComputeFeedID(policy.Name) || h.PolicyHash != policyHash || h.RequestHash != req.RequestHash {
		return nil, fmt.Errorf("observation differs from expected feed, policy, or request")
	}
	if h.CaBundleHash != opts.ExpectedCaHash {
		return nil, fmt.Errorf("unexpected HTTPS CA bundle")
	}
	if h.Challenge != opts.Challenge {
		return nil, fmt.Errorf("unexpected verifier challenge")
	}

	if err := protocol.CheckObservationTime(policy, h, observed); err != nil {
		return nil, err
	}
	// The HTTPS CA must cover the whole fetch. A distrust cutoff also applies to archived evidence.
	if h.StartedAtMs < opts.CAActiveFromMs || opts.CARetireAtMs != 0 && observed >= opts.CARetireAtMs ||
		opts.CADistrustFromMs != 0 && observed >= opts.CADistrustFromMs {
		return nil, fmt.Errorf("HTTPS CA was outside its trusted interval")
	}
	if !opts.Historical {
		now := opts.NowMs
		if now == 0 || now > math.MaxInt64 || opts.MaxAgeMs == 0 {
			return nil, fmt.Errorf("live checks require a clock and a positive maximum age")
		}
		nowTime := time.UnixMilli(int64(now))
		if nowTime.Before(from) || nowTime.After(until) {
			return nil, fmt.Errorf("Nitro signing chain is outside its validity interval")
		}
		if now < opts.CAActiveFromMs || opts.CARetireAtMs != 0 && now >= opts.CARetireAtMs || opts.CADistrustFromMs != 0 && now >= opts.CADistrustFromMs {
			return nil, fmt.Errorf("HTTPS CA is outside its current trust interval")
		}
		var skew uint64
		if policy.Time.MaxClockSkewMs != nil {
			skew = min(opts.MaxSkewMs, *policy.Time.MaxClockSkewMs)
		}
		if observed > now && observed-now > skew || now > observed && now-observed > opts.MaxAgeMs {
			return nil, fmt.Errorf("signed observation time is outside the live window")
		}
		if h.HasSourceTime == 1 {
			age := opts.MaxAgeMs
			if limit := policy.Time.MaxSourceAgeMs; limit != nil {
				age = min(age, *limit)
			}
			for _, clock := range []uint64{now, observed} {
				source := h.SourceTimestampMs
				if source > clock && source-clock > skew || clock > source && clock-source > age {
					return nil, fmt.Errorf("source event time is outside the live window")
				}
			}
		}
	}
	return &VerifiedSummary{
		Verified:          true,
		Feed:              policy.Name,
		FeedID:            policy.FeedID,
		PolicyHash:        hex.EncodeToString(policyHash[:]),
		RequestHash:       hex.EncodeToString(req.RequestHash[:]),
		CaBundleHash:      hex.EncodeToString(h.CaBundleHash[:]),
		Challenge:         hex.EncodeToString(h.Challenge[:]),
		StartedAtMs:       h.StartedAtMs,
		ObservedAtMs:      observed,
		SourceTimestampMs: h.SourceTimestampMs,
		Decoded:           decoded,
	}, nil
}

func LoadMeasurements(path string) ([3][48]byte, error) {
	var zero [3][48]byte
	raw, err := protocol.ReadFileBounded(path, 64<<10)
	if err != nil {
		return zero, err
	}
	if _, err := protocol.ParseStrictJSON(raw, protocol.DefaultJSONLimits); err != nil {
		return zero, err
	}
	var m struct {
		Measurements struct{ PCR0, PCR1, PCR2 string }
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		return zero, err
	}
	return ParsePCRValues([]string{m.Measurements.PCR0, m.Measurements.PCR1, m.Measurements.PCR2})
}

func ParsePCRs(csv string) ([3][48]byte, error) {
	return ParsePCRValues(strings.Split(csv, ","))
}

func ParsePCRValues(values []string) ([3][48]byte, error) {
	var pcrs [3][48]byte
	if len(values) != 3 {
		return pcrs, fmt.Errorf("expected three PCRs")
	}
	for i, s := range values {
		b, err := hex.DecodeString(s)
		if err != nil || len(b) != 48 {
			return pcrs, fmt.Errorf("PCR%d must contain 48 bytes", i)
		}
		copy(pcrs[i][:], b)
		if pcrs[i] == ([48]byte{}) {
			return pcrs, fmt.Errorf("PCR%d cannot be zero", i)
		}
	}
	return pcrs, nil
}

const PathLenUnlimited uint8 = 255

// CertState captures the issuer/subject state committed between consecutive
// 1-signature nitro_chain link proofs.
type CertState struct {
	RootHash        [32]byte
	KeyX            [48]byte
	KeyY            [48]byte
	Subject         [192]byte // DER subject SEQUENCE contents, with length stored in byte 191
	ValidFromMs     uint64
	ValidUntilMs    uint64
	MaxRemainingCAs uint8
}

// CertStateHash matches nitro_common::hashes::cert_state_hash:
// SHA256("nanofetch:nitro-cert:v2" || rootHash || keyX || keyY || subject[0..192] || validFromMs || validUntilMs || maxRemainingCAs).
func CertStateHash(st CertState) [32]byte {
	var fromBE, untilBE [8]byte
	binary.BigEndian.PutUint64(fromBE[:], st.ValidFromMs)
	binary.BigEndian.PutUint64(untilBE[:], st.ValidUntilMs)
	return protocol.SHA256Chunks(
		[]byte("nanofetch:nitro-cert:v2"),
		st.RootHash[:],
		st.KeyX[:],
		st.KeyY[:],
		st.Subject[:],
		fromBE[:],
		untilBE[:],
		[]byte{st.MaxRemainingCAs},
	)
}

func encodeDERNameBody(rawSeq []byte) ([192]byte, error) {
	var out [192]byte
	if len(rawSeq) < 2 || rawSeq[0] != 0x30 {
		return out, fmt.Errorf("DER name must start with SEQUENCE")
	}
	var pos, bodyLen int
	switch first := rawSeq[1]; {
	case first < 128:
		pos, bodyLen = 2, int(first)
	case first == 0x81 && len(rawSeq) >= 3 && rawSeq[2] >= 128:
		pos, bodyLen = 3, int(rawSeq[2])
	case first == 0x82 && len(rawSeq) >= 4 && rawSeq[2] > 0:
		pos, bodyLen = 4, int(rawSeq[2])*256+int(rawSeq[3])
	default:
		return out, fmt.Errorf("invalid DER name length")
	}
	if pos+bodyLen != len(rawSeq) || bodyLen == 0 || bodyLen >= 192 {
		return out, fmt.Errorf("DER name body length %d outside [1, 191]", bodyLen)
	}
	copy(out[:bodyLen], rawSeq[pos:])
	out[191] = byte(bodyLen)
	return out, nil
}

func extractP384Key(cert *x509.Certificate) ([48]byte, [48]byte, error) {
	var x, y [48]byte
	pub, ok := cert.PublicKey.(*ecdsa.PublicKey)
	if !ok || pub.Curve != elliptic.P384() {
		return x, y, fmt.Errorf("certificate key is not P-384")
	}
	point, err := pub.Bytes()
	if err != nil || len(point) != 97 || point[0] != 0x04 {
		return x, y, fmt.Errorf("unexpected P-384 public key encoding")
	}
	copy(x[:], point[1:49])
	copy(y[:], point[49:97])
	return x, y, nil
}

// RootCertState builds the initial CertState anchor from a trusted Nitro root certificate.
func RootCertState(root *x509.Certificate) (CertState, [32]byte, error) {
	var zero CertState
	var zeroHash [32]byte
	if root == nil || len(root.Raw) == 0 {
		return zero, zeroHash, fmt.Errorf("missing root certificate")
	}
	x, y, err := extractP384Key(root)
	if err != nil {
		return zero, zeroHash, err
	}
	subj, err := encodeDERNameBody(root.RawSubject)
	if err != nil {
		return zero, zeroHash, err
	}
	if root.NotBefore.UnixMilli() < 0 || root.NotAfter.UnixMilli() < 0 {
		return zero, zeroHash, fmt.Errorf("root certificate validity predates Unix epoch")
	}
	maxRem := PathLenUnlimited
	if root.MaxPathLen >= 0 && (root.MaxPathLen > 0 || root.MaxPathLenZero) {
		if root.MaxPathLen > 127 {
			return zero, zeroHash, fmt.Errorf("root pathlen out of range")
		}
		maxRem = uint8(root.MaxPathLen)
	}
	st := CertState{
		RootHash:        sha256.Sum256(root.Raw),
		KeyX:            x,
		KeyY:            y,
		Subject:         subj,
		ValidFromMs:     uint64(root.NotBefore.UnixMilli()),
		ValidUntilMs:    uint64(root.NotAfter.UnixMilli()),
		MaxRemainingCAs: maxRem,
	}
	return st, CertStateHash(st), nil
}

// ChainLink describes one issuer -> child certificate step in the chain.
type ChainLink struct {
	Issuer       CertState
	ChildDER     []byte
	IsLeaf       bool
	InStateHash  [32]byte
	OutStateHash [32]byte // CertStateHash when !IsLeaf, LeafBindingHash when IsLeaf
	ValidFromMs  uint64   // 0 when !IsLeaf, intersected chain validFrom when IsLeaf
	ValidUntilMs uint64   // 0 when !IsLeaf, intersected chain validUntil when IsLeaf
}

// BuildChainLinks computes every issuer -> child transition across certs[0..N-1]
// (root..leaf) matching the exact state hashes constrained by nitro_chain.
func BuildChainLinks(certs [][]byte) ([]ChainLink, error) {
	if len(certs) < 2 {
		return nil, fmt.Errorf("certificate chain requires at least root and leaf")
	}
	rootCert, err := x509.ParseCertificate(certs[0])
	if err != nil {
		return nil, fmt.Errorf("parse root certificate: %w", err)
	}
	issuer, inHash, err := RootCertState(rootCert)
	if err != nil {
		return nil, err
	}
	links := make([]ChainLink, 0, len(certs)-1)
	for i := 1; i < len(certs); i++ {
		cert, err := x509.ParseCertificate(certs[i])
		if err != nil {
			return nil, fmt.Errorf("parse certificate %d: %w", i, err)
		}
		x, y, err := extractP384Key(cert)
		if err != nil {
			return nil, fmt.Errorf("certificate %d: %w", i, err)
		}
		subj, err := encodeDERNameBody(cert.RawSubject)
		if err != nil {
			return nil, fmt.Errorf("certificate %d: %w", i, err)
		}
		if cert.NotBefore.UnixMilli() < 0 || cert.NotAfter.UnixMilli() < 0 {
			return nil, fmt.Errorf("certificate %d validity predates Unix epoch", i)
		}
		vFrom := max(issuer.ValidFromMs, uint64(cert.NotBefore.UnixMilli()))
		vUntil := min(issuer.ValidUntilMs, uint64(cert.NotAfter.UnixMilli()))
		if vFrom > vUntil {
			return nil, fmt.Errorf("certificate %d produces empty validity interval", i)
		}
		isLeaf := i == len(certs)-1
		link := ChainLink{
			Issuer:      issuer,
			ChildDER:    certs[i],
			IsLeaf:      isLeaf,
			InStateHash: inHash,
		}
		if isLeaf {
			link.OutStateHash = LeafBindingHash(issuer.RootHash, x, y)
			link.ValidFromMs = vFrom
			link.ValidUntilMs = vUntil
			links = append(links, link)
			break
		}
		if issuer.MaxRemainingCAs == 0 {
			return nil, fmt.Errorf("certificate %d exceeds issuer pathLenConstraint", i)
		}
		budget := issuer.MaxRemainingCAs
		if budget != PathLenUnlimited {
			budget--
		}
		childPathLen := PathLenUnlimited
		if cert.MaxPathLen >= 0 && (cert.MaxPathLen > 0 || cert.MaxPathLenZero) {
			if cert.MaxPathLen > 127 {
				return nil, fmt.Errorf("certificate %d pathLenConstraint exceeds the proof profile", i)
			}
			childPathLen = uint8(cert.MaxPathLen)
		}
		nextMax := min(budget, childPathLen)
		nextIssuer := CertState{
			RootHash:        issuer.RootHash,
			KeyX:            x,
			KeyY:            y,
			Subject:         subj,
			ValidFromMs:     vFrom,
			ValidUntilMs:    vUntil,
			MaxRemainingCAs: nextMax,
		}
		outHash := CertStateHash(nextIssuer)
		link.OutStateHash = outHash
		links = append(links, link)
		issuer = nextIssuer
		inHash = outHash
	}
	return links, nil
}

// LeafBindingHash binds a Nitro leaf P-384 public key to the root certificate
// DER digest that certified it: SHA256("nanofetch:nitro-leaf:v2" || rootHash || leafX || leafY).
func LeafBindingHash(rootDERSha256 [32]byte, leafX, leafY [48]byte) [32]byte {
	return protocol.SHA256Chunks(
		[]byte("nanofetch:nitro-leaf:v2"),
		rootDERSha256[:],
		leafX[:],
		leafY[:],
	)
}

// UnifiedPolicyHash commits to every verifier-pinned configuration parameter in one digest:
// SHA256("nanofetch:policy:v2" || be16(version) || rootHash || pcr0 || pcr1 || pcr2 || caHash || feedPolicyHash || requestHash).
func UnifiedPolicyHash(
	version uint16,
	rootDERSha256 [32]byte,
	pcrs [3][48]byte,
	caBundleHash [32]byte,
	feedPolicyHash [32]byte,
	requestHash [32]byte,
) [32]byte {
	var ver [2]byte
	binary.BigEndian.PutUint16(ver[:], version)
	return protocol.SHA256Chunks(
		[]byte("nanofetch:policy:v2"),
		ver[:],
		rootDERSha256[:],
		pcrs[0][:],
		pcrs[1][:],
		pcrs[2][:],
		caBundleHash[:],
		feedPolicyHash[:],
		requestHash[:],
	)
}

// EncodeObservationPayload encodes the consumer-facing payload verified by the ZK proof:
// be64(observedAtMs) || hasSourceTime(1) || be64(sourceTimestampMs) || challenge(32) || be16(resultLen) || packedResult.
func EncodeObservationPayload(observedAtMs uint64, canonicalPayload []byte) ([]byte, error) {
	if len(canonicalPayload) < protocol.PayloadHeaderBytes {
		return nil, fmt.Errorf("canonical payload shorter than header")
	}
	resultLen := binary.BigEndian.Uint16(canonicalPayload[179:181])
	if len(canonicalPayload) != protocol.PayloadHeaderBytes+int(resultLen) {
		return nil, fmt.Errorf("canonical payload length mismatch")
	}
	out := make([]byte, 8+1+8+32+2+int(resultLen))
	binary.BigEndian.PutUint64(out[0:8], observedAtMs)
	out[8] = canonicalPayload[138]              // hasSourceTime
	copy(out[9:17], canonicalPayload[139:147])  // sourceTimestampMs
	copy(out[17:49], canonicalPayload[147:179]) // challenge
	copy(out[49:51], canonicalPayload[179:181]) // resultLen
	copy(out[51:], canonicalPayload[181:])      // packedResult
	return out, nil
}

// ResultHash commits to the observation payload: SHA256("nanofetch:result:v2" || observationPayload).
func ResultHash(observationPayload []byte) [32]byte {
	return protocol.SHA256Chunks([]byte("nanofetch:result:v2"), observationPayload)
}

// NitroParts holds the exact COSE signature input, signature scalars, DER
// certificate chain (root..leaf), and leaf P-384 key extracted from a verified
// Nitro attestation document.
type NitroParts struct {
	SignedMessage   []byte
	R               [48]byte
	S               [48]byte
	Certs           [][]byte // root..leaf order
	RootHash        [32]byte
	LeafX           [48]byte
	LeafY           [48]byte
	LeafBindingHash [32]byte
}

func ExtractNitroParts(document []byte) (*NitroParts, error) {
	if len(document) == 0 || len(document) > protocol.MaxAttestationBytes {
		return nil, fmt.Errorf("invalid Nitro document size")
	}
	if document[0] == 0xd2 {
		document = document[1:]
	}
	var envelope struct {
		_           struct{} `cbor:",toarray"`
		Protected   []byte
		Unprotected map[int]any
		Payload     []byte
		Signature   []byte
	}
	if err := cbor.Unmarshal(document, &envelope); err != nil {
		return nil, fmt.Errorf("decode COSE envelope: %w", err)
	}
	if len(envelope.Signature) != 96 {
		return nil, fmt.Errorf("expected 96-byte ES384 signature, got %d", len(envelope.Signature))
	}
	var body struct {
		Certificate []byte   `cbor:"certificate"`
		CABundle    [][]byte `cbor:"cabundle"`
	}
	if err := cbor.Unmarshal(envelope.Payload, &body); err != nil {
		return nil, fmt.Errorf("decode Nitro payload certificates: %w", err)
	}
	if len(body.CABundle) == 0 || len(body.Certificate) == 0 {
		return nil, fmt.Errorf("missing certificates in Nitro document")
	}
	leaf, err := x509.ParseCertificate(body.Certificate)
	if err != nil {
		return nil, fmt.Errorf("parse leaf certificate: %w", err)
	}
	pub, ok := leaf.PublicKey.(*ecdsa.PublicKey)
	if !ok || pub.Curve != elliptic.P384() {
		return nil, fmt.Errorf("leaf certificate key is not P-384")
	}
	point, err := pub.Bytes()
	if err != nil || len(point) != 97 || point[0] != 0x04 {
		return nil, fmt.Errorf("unexpected leaf P-384 public key encoding")
	}
	signedMessage, err := cbor.Marshal([]any{"Signature1", envelope.Protected, []byte{}, envelope.Payload})
	if err != nil {
		return nil, fmt.Errorf("encode COSE Sig_structure: %w", err)
	}
	certs := make([][]byte, 0, len(body.CABundle)+1)
	certs = append(certs, body.CABundle...)
	certs = append(certs, body.Certificate)

	var parts NitroParts
	parts.SignedMessage = signedMessage
	copy(parts.R[:], envelope.Signature[:48])
	copy(parts.S[:], envelope.Signature[48:])
	parts.Certs = certs
	parts.RootHash = sha256.Sum256(certs[0])
	copy(parts.LeafX[:], point[1:49])
	copy(parts.LeafY[:], point[49:97])
	parts.LeafBindingHash = LeafBindingHash(parts.RootHash, parts.LeafX, parts.LeafY)
	return &parts, nil
}
