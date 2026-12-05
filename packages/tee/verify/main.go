package main

import (
	"bytes"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"math"
	"os"
	"strings"
	"time"

	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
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

	policy, policyHash, err := protocol.LoadAndHashPolicy(opts.RawPolicyJSON)
	if err != nil {
		return nil, err
	}
	req, err := protocol.ResolveRequest(policy)
	if err != nil {
		return nil, err
	}
	h, decoded, err := protocol.DecodeCanonicalPayload(e.CanonicalPayload, policy.Output)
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

	observed := att.TimestampMs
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
		if nowTime.Before(att.ValidFrom) || nowTime.After(att.ValidUntil) {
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
	return &VerifiedSummary{Verified: true, Feed: policy.Name, FeedID: policy.FeedID,
		PolicyHash: hex.EncodeToString(policyHash[:]), RequestHash: hex.EncodeToString(req.RequestHash[:]),
		CaBundleHash: hex.EncodeToString(h.CaBundleHash[:]), Challenge: hex.EncodeToString(h.Challenge[:]),
		StartedAtMs: h.StartedAtMs, ObservedAtMs: observed, SourceTimestampMs: h.SourceTimestampMs, Decoded: decoded}, nil
}

func run() error {
	showVersion := flag.Bool("version", false, "print version and exit")
	response := flag.String("response", "", "observation JSON file or - for stdin")
	policy := flag.String("policy", "", "expected fixed policy JSON file")
	ca := flag.String("ca", "", "expected HTTPS CA PEM file")
	caHash := flag.String("ca-hash", "", "expected SHA-256 of the HTTPS CA file")
	pcrs := flag.String("pcrs", "", "comma-separated trusted PCR0,PCR1,PCR2")
	measurements := flag.String("measurements", "", "trusted nitro-cli measurement file for the release")
	challenge := flag.String("challenge", "", "expected nonzero 32-byte challenge in lowercase hex")
	var opts VerifyOptions
	flag.Uint64Var(&opts.MaxAgeMs, "max-age-ms", 60_000, "maximum live observation and source age")
	flag.Uint64Var(&opts.MaxSkewMs, "max-skew-ms", 0, "maximum future clock skew allowed by caller")
	flag.Uint64Var(&opts.CAActiveFromMs, "ca-active-from-ms", 0, "first trusted HTTPS CA timestamp")
	flag.Uint64Var(&opts.CARetireAtMs, "ca-retire-at-ms", 0, "first timestamp after HTTPS CA retirement")
	flag.Uint64Var(&opts.CADistrustFromMs, "ca-distrust-from-ms", 0, "earliest affected timestamp of a CA compromise")
	flag.BoolVar(&opts.Historical, "historical", false, "verify at attestation time for archive use")
	flag.Parse()
	if *showVersion {
		fmt.Printf("nanofetch-verify v%d\n", protocol.ProtocolVersion)
		return nil
	}
	if *response == "" || *policy == "" || (*ca == "") == (*caHash == "") || (*pcrs == "") == (*measurements == "") || flag.NArg() != 0 {
		return fmt.Errorf("supply --response, --policy, either --ca or --ca-hash, and either --measurements or --pcrs")
	}
	var err error
	opts.NitroRootCert, err = verificationRoot()
	if err != nil {
		return err
	}
	opts.RawPolicyJSON, err = protocol.ReadFileBounded(*policy, protocol.MaxPolicyBytes)
	if err != nil {
		return err
	}
	if *ca != "" {
		raw, err := protocol.ReadFileBounded(*ca, protocol.MaxCABundleBytes)
		if err != nil {
			return err
		}
		_, opts.ExpectedCaHash, _, err = protocol.ParsePinnedCertPool(raw)
		if err != nil {
			return err
		}
	} else {
		opts.ExpectedCaHash, err = protocol.ParseHex32(*caHash, "ca-hash")
		if err != nil {
			return err
		}
	}
	values := strings.Split(*pcrs, ",")
	if *measurements != "" {
		raw, err := protocol.ReadFileBounded(*measurements, 64<<10)
		if err != nil {
			return err
		}
		var m struct {
			Measurements struct{ PCR0, PCR1, PCR2 string }
		}
		if _, err := protocol.ParseStrictJSON(raw, protocol.DefaultJSONLimits); err != nil {
			return err
		}
		if err := json.Unmarshal(raw, &m); err != nil {
			return err
		}
		values = []string{m.Measurements.PCR0, m.Measurements.PCR1, m.Measurements.PCR2}
	}
	if len(values) != 3 {
		return fmt.Errorf("expected three PCRs")
	}
	for i, s := range values {
		b, err := hex.DecodeString(s)
		if err != nil || len(b) != 48 {
			return fmt.Errorf("PCR%d must contain 48 bytes", i)
		}
		copy(opts.ExpectedPCRs[i][:], b)
		if opts.ExpectedPCRs[i] == ([48]byte{}) {
			return fmt.Errorf("PCR%d cannot be zero", i)
		}
	}
	if *challenge != "" {
		opts.Challenge, err = protocol.ParseHex32(*challenge, "challenge")
		if err != nil || opts.Challenge == ([32]byte{}) {
			return fmt.Errorf("invalid verifier challenge")
		}
	}
	var raw []byte
	if *response == "-" {
		raw, err = protocol.ReadBounded(os.Stdin, protocol.MaxEvidenceJSONBytes)
	} else {
		raw, err = protocol.ReadFileBounded(*response, protocol.MaxEvidenceJSONBytes)
	}
	if err != nil {
		return err
	}
	if _, err = protocol.DecodeObject(raw, &opts.Response); err != nil {
		return err
	}
	opts.NowMs = uint64(time.Now().UnixMilli())
	summary, err := VerifyObservation(opts)
	if err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(summary)
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
