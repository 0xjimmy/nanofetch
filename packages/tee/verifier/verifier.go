// Package verifier validates raw Nitro documents and computes the trusted policy digest.
package verifier

import (
	"bytes"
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

type NitroParts struct {
	SignedMessage []byte
	R             [48]byte
	S             [48]byte
	Certs         [][]byte // root..leaf order
	RootHash      [32]byte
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
	return &parts, nil
}
