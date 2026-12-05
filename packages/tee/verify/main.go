package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"time"

	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
	"github.com/0xjimmy/nanofetch/packages/tee/verifier"
)

type VerifyOptions = verifier.VerifyOptions
type VerifiedSummary = verifier.VerifiedSummary

func VerifyObservation(opts VerifyOptions) (*VerifiedSummary, error) {
	return verifier.VerifyObservation(opts)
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
	var opts verifier.VerifyOptions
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
	if *measurements != "" {
		opts.ExpectedPCRs, err = verifier.LoadMeasurements(*measurements)
	} else {
		opts.ExpectedPCRs, err = verifier.ParsePCRs(*pcrs)
	}
	if err != nil {
		return err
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
	summary, err := verifier.VerifyObservation(opts)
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
