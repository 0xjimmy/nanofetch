// nitro-proof runs the pinned native backend and checks its public inputs.
package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/0xjimmy/nanofetch/packages/circuits/evm"
	"github.com/0xjimmy/nanofetch/packages/circuits/internal/nitro"
	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
)

const profile = "nitro-observation-v2-p384-whir-1"
const proofLimit = 8 << 20

type result struct {
	EvidenceKind      string                  `json:"evidenceKind"`
	ProfileID         string                  `json:"profileId"`
	VerifierKeySHA256 string                  `json:"verifierKeySha256"`
	Raw               protocol.ObserveSuccess `json:"rawEvidence"`
	Proof             []byte                  `json:"proof"`
	Inputs            []string                `json:"publicInputs"`
	Observation       json.RawMessage         `json:"observation"`
}

// Only inspect the pinned CLI's public input display after verify succeeds on
// the same private file. Match every index and every field value in order.
func checkInputs(output []byte, expected []string) error {
	lines := []string{"Public Inputs:", "==============", "public_inputs ([Field; 14]):"}
	for i, value := range expected {
		lines = append(lines, fmt.Sprintf("[%d]: %s", i, value))
	}
	var actual []string
	scanner := bufio.NewScanner(bytes.NewReader(output))
	for scanner.Scan() {
		actual = append(actual, strings.TrimSpace(scanner.Text()))
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	if !slices.Equal(actual, lines) {
		return fmt.Errorf("proof contains different public inputs")
	}
	return nil
}

func run(ctx context.Context) error {
	if len(os.Args) < 2 {
		return fmt.Errorf("usage: nitro-proof witness|prove|verify")
	}
	mode := os.Args[1]
	flags := flag.NewFlagSet(mode, flag.ContinueOnError)
	backend := flags.String("backend", "provekit-cli", "native ProveKit CLI 1.0.3")
	key := flags.String("vk", "", "prepared verifier key")
	pin := flags.String("vk-sha256", "", "trusted SHA-256 of the verifier key")
	pk := flags.String("pk", "", "prepared prover key")
	rawVerifier := flags.String("raw-verifier", "nanofetch-verify", "trusted raw observation verifier")
	policy := flags.String("policy", "", "caller-selected policy file")
	measurements := flags.String("measurements", "", "trusted Nitro release measurements")
	challenge := flags.String("challenge", "", "expected request challenge")
	ca := flags.String("ca-hash", "", "expected HTTPS CA digest")
	age := flags.Uint64("max-age-ms", 60000, "maximum live observation age")
	abiOut := flags.String("abi-out", "", "write verified Ethereum ABI argument bytes to a file")
	historical := flags.Bool("historical", false, "verify at the signed time")
	if err := flags.Parse(os.Args[2:]); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return fmt.Errorf("unexpected arguments")
	}
	var res result
	var raw []byte
	var err error
	switch mode {
	case "witness", "prove":
		raw, err = protocol.ReadBounded(os.Stdin, protocol.MaxEvidenceJSONBytes)
		if err == nil {
			_, err = protocol.DecodeObject(raw, &res.Raw)
		}
	case "verify":
		raw, err = protocol.ReadBounded(os.Stdin, 2*proofLimit)
		if err == nil {
			_, err = protocol.DecodeObject(raw, &res)
		}
	default:
		return fmt.Errorf("unknown operation %q", mode)
	}
	if err != nil {
		return err
	}
	if *abiOut != "" && mode != "verify" {
		return fmt.Errorf("abi-out requires verify")
	}
	if mode == "witness" {
		_, err = nitro.WriteWitness(os.Stdout, res.Raw)
		return err
	}
	challengeBytes, err := protocol.ParseHex32(*challenge, "challenge")
	if err != nil || challengeBytes == ([32]byte{}) {
		return fmt.Errorf("supply the caller's nonzero challenge")
	}
	if mode == "prove" && *historical {
		return fmt.Errorf("live proving requires a freshness check")
	}
	if mode == "verify" && (res.EvidenceKind != "zk-nitro-v2" || res.ProfileID != profile || res.VerifierKeySHA256 != *pin || len(res.Proof) == 0 || len(res.Proof) > proofLimit) {
		return fmt.Errorf("wrong proof profile, key, or size")
	}
	keyFile, err := os.Open(*key)
	if err != nil {
		return err
	}
	defer keyFile.Close()
	h := sha256.New()
	if _, err := io.Copy(h, keyFile); err != nil {
		return err
	}
	if hex.EncodeToString(h.Sum(nil)) != *pin {
		return fmt.Errorf("verifier key differs from trusted digest")
	}
	dir, err := os.MkdirTemp("", "nanofetch-proof-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	proofPath := filepath.Join(dir, "proof.np")
	command := func(args ...string) *exec.Cmd {
		cmd := exec.CommandContext(ctx, *backend, args...)
		cmd.Stderr = os.Stderr
		return cmd
	}
	expected, err := evm.ExpectedInputs(res.Raw)
	if err != nil {
		return err
	}
	values := nitro.Decimal(expected)
	if mode == "prove" {
		file := filepath.Join(dir, "Prover.toml")
		f, err := os.OpenFile(file, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err != nil {
			return err
		}
		_, err = nitro.WriteWitness(f, res.Raw)
		closeErr := f.Close()
		if err != nil {
			return err
		}
		if closeErr != nil {
			return closeErr
		}
		prover := command("prove", "-p", *pk, "-i", file, "-o", proofPath)
		started := time.Now()
		if err := prover.Run(); err != nil {
			return err
		}
		res.Proof, err = protocol.ReadFileBounded(proofPath, proofLimit)
		if err != nil {
			return err
		}
		if usage, ok := prover.ProcessState.SysUsage().(*syscall.Rusage); ok {
			fmt.Fprintf(os.Stderr, "nanofetch proof duration_ms=%d peak_rss_kib=%d proof_bytes=%d\n", time.Since(started).Milliseconds(), usage.Maxrss, len(res.Proof))
		}
		res.EvidenceKind = "zk-nitro-v2"
		res.ProfileID = profile
		res.VerifierKeySHA256 = *pin
		res.Inputs = values
	} else {
		if !slices.Equal(res.Inputs, values) {
			return fmt.Errorf("response public inputs differ from raw evidence")
		}
		if err := os.WriteFile(proofPath, res.Proof, 0600); err != nil {
			return err
		}
	}
	if err := command("verify", "-v", *key, "--proof", proofPath).Run(); err != nil {
		return err
	}
	display, err := command("show-inputs", *key, proofPath).Output()
	if err != nil {
		return err
	}
	if err := checkInputs(display, values); err != nil {
		return err
	}
	args := []string{"--response", "-", "--policy", *policy, "--ca-hash", *ca, "--measurements", *measurements, "--challenge", *challenge, "--max-age-ms", strconv.FormatUint(*age, 10)}
	if *historical {
		args = append(args, "--historical")
	}
	cmd := exec.CommandContext(ctx, *rawVerifier, args...)
	payload, err := json.Marshal(res.Raw)
	if err != nil {
		return err
	}
	cmd.Stdin = bytes.NewReader(payload)
	cmd.Stderr = os.Stderr
	summary, err := cmd.Output()
	if err != nil {
		return fmt.Errorf("raw observation verification: %w", err)
	}
	if mode == "verify" {
		supplied, err := protocol.ParseStrictJSON(res.Observation, protocol.DefaultJSONLimits)
		if err != nil {
			return err
		}
		verified, err := protocol.ParseStrictJSON(summary, protocol.DefaultJSONLimits)
		if err != nil {
			return err
		}
		if !reflect.DeepEqual(supplied, verified) {
			return fmt.Errorf("observation differs from verified data")
		}
		if *abiOut != "" {
			arguments, err := evm.EncodeArguments(res.Raw.CanonicalPayload, res.Proof, expected)
			if err != nil {
				return err
			}
			if err := os.WriteFile(*abiOut, arguments, 0600); err != nil {
				return err
			}
		}
		_, err = os.Stdout.Write(summary)
		return err
	}
	res.Observation = json.RawMessage(bytes.TrimSpace(summary))
	return json.NewEncoder(os.Stdout).Encode(res)
}

func main() {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if err := run(ctx); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
