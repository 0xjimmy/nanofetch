// nitro-proof generates and verifies Barretenberg UltraHonk proofs for
// Nitro v2 observations (1-sig observation proof + cacheable 1-sig per-link chain proofs).
package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/x509"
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
	"strings"
	"syscall"
	"time"

	"github.com/0xjimmy/nanofetch/packages/circuits/evm"
	"github.com/0xjimmy/nanofetch/packages/circuits/internal/nitro"
	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
	"github.com/0xjimmy/nanofetch/packages/tee/verifier"
)

const (
	profileID  = "nitro-observation-v2-p384-ultrahonk-evm-1"
	proofLimit = 1 << 20 // UltraHonk proofs are ~10–16 KiB; cap generously at 1 MiB.
)

var (
	obsBitLimits       = []int{128, 128, 128, 128, 128, 128, 64}
	chainLinkBitLimits = []int{128, 128, 128, 128, 1, 64, 64}
)

type ChainLinkProof struct {
	InStateHash  string `json:"inStateHash"`
	OutStateHash string `json:"outStateHash"`
	IsLeaf       bool   `json:"isLeaf"`
	ValidFromMs  uint64 `json:"validFromMs,omitempty"`
	ValidUntilMs uint64 `json:"validUntilMs,omitempty"`
	Proof        []byte `json:"proof,omitempty"`
	Cached       bool   `json:"cached"`
}

type ZKObserveSuccess struct {
	EvidenceKind        string                  `json:"evidenceKind"`
	ProfileID           string                  `json:"profileId"`
	ProtocolVersion     uint16                  `json:"protocolVersion"`
	PolicyHash          string                  `json:"policyHash"`
	ResultHash          string                  `json:"resultHash"`
	LeafBindingHash     string                  `json:"leafBindingHash"`
	ObservedAtMs        uint64                  `json:"observedAtMs"`
	ValidFromMs         uint64                  `json:"validFromMs"`
	ValidUntilMs        uint64                  `json:"validUntilMs"`
	ObservationVkSHA256 string                  `json:"observationVkSha256"`
	ChainVkSHA256       string                  `json:"chainVkSha256"`
	ObservationPayload  []byte                  `json:"observationPayload"`
	ObservationProof    []byte                  `json:"observationProof"`
	ChainLinks          []ChainLinkProof        `json:"chainLinks"`
	RawEvidence         protocol.ObserveSuccess `json:"rawEvidence"`
	Observation         json.RawMessage         `json:"observation"`
}

func sha256FileHex(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func verifyPinnedFile(path, expectedHex, label string) error {
	if _, err := protocol.ParseHex32(expectedHex, label); err != nil {
		return err
	}
	got, err := sha256FileHex(path)
	if err != nil {
		return fmt.Errorf("read %s: %w", label, err)
	}
	if got != expectedHex {
		return fmt.Errorf("%s digest %s differs from trusted pin %s", label, got, expectedHex)
	}
	return nil
}

func requireVersion(ctx context.Context, path, expected string) error {
	version, err := exec.CommandContext(ctx, path, "--version").Output()
	if err != nil {
		return fmt.Errorf("read %s version: %w", path, err)
	}
	if got := strings.TrimSpace(string(version)); got != expected {
		return fmt.Errorf("%s reports version %q, want %q", path, got, expected)
	}
	return nil
}

// Check live policy again at delivery. A cold proof may take longer than the
// caller allows, or cross a certificate or CA cutoff after it starts.
func checkLiveAtDelivery(opts verifier.VerifyOptions, now time.Time) error {
	if opts.Historical {
		return nil
	}
	opts.NowMs = uint64(now.UnixMilli())
	if _, err := verifier.VerifyObservation(opts); err != nil {
		return fmt.Errorf("raw observation verification at delivery: %w", err)
	}
	return nil
}

type proveMetrics struct {
	durationMs int64
	peakRSSKiB int64
	proofBytes int
}

func proveWithBB(
	ctx context.Context,
	noirExecPath, bbPath, circuitPath, vkPath, dir, name string,
	witnessTOML []byte,
	expectedPubBin []byte,
) ([]byte, proveMetrics, error) {
	var m proveMetrics
	started := time.Now()
	proverFile := filepath.Join(dir, name+".toml")
	if err := os.WriteFile(proverFile, witnessTOML, 0600); err != nil {
		return nil, m, err
	}
	execCmd := exec.CommandContext(ctx, noirExecPath,
		"--artifact-path", circuitPath,
		"--prover-file", proverFile,
		"--output-dir", dir,
		"--witness-name", name,
	)
	execCmd.Stderr = os.Stderr
	if err := execCmd.Run(); err != nil {
		return nil, m, fmt.Errorf("noir-execute %s: %w", name, err)
	}
	witnessPath := filepath.Join(dir, name+".gz")
	outDir := filepath.Join(dir, name+"-out")
	if err := os.MkdirAll(outDir, 0700); err != nil {
		return nil, m, err
	}
	proveCmd := exec.CommandContext(ctx, bbPath, "prove",
		"-b", circuitPath,
		"-w", witnessPath,
		"-k", vkPath,
		"-t", "evm",
		"-o", outDir,
	)
	proveCmd.Stderr = os.Stderr
	if err := proveCmd.Run(); err != nil {
		return nil, m, fmt.Errorf("bb prove %s: %w", name, err)
	}
	if usage, ok := proveCmd.ProcessState.SysUsage().(*syscall.Rusage); ok {
		m.peakRSSKiB = usage.Maxrss
	}
	m.durationMs = time.Since(started).Milliseconds()

	proofBytes, err := protocol.ReadFileBounded(filepath.Join(outDir, "proof"), proofLimit)
	if err != nil {
		return nil, m, fmt.Errorf("read proof %s: %w", name, err)
	}
	actualPub, err := protocol.ReadFileBounded(filepath.Join(outDir, "public_inputs"), 64<<10)
	if err != nil {
		return nil, m, fmt.Errorf("read public_inputs %s: %w", name, err)
	}
	if !bytes.Equal(actualPub, expectedPubBin) {
		return nil, m, fmt.Errorf("prover emitted unexpected public inputs for %s", name)
	}
	if err := verifyWithBB(ctx, bbPath, vkPath, filepath.Join(outDir, "proof"), expectedPubBin, dir, name); err != nil {
		return nil, m, err
	}
	m.proofBytes = len(proofBytes)
	return proofBytes, m, nil
}

func verifyWithBB(
	ctx context.Context,
	bbPath, vkPath, proofPath string,
	expectedPubBin []byte,
	dir, name string,
) error {
	pubPath := filepath.Join(dir, name+".pub")
	if err := os.WriteFile(pubPath, expectedPubBin, 0600); err != nil {
		return err
	}
	cmd := exec.CommandContext(ctx, bbPath, "verify",
		"-p", proofPath,
		"-k", vkPath,
		"-i", pubPath,
		"-t", "evm",
	)
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("bb verify %s: %w", name, err)
	}
	return nil
}

func parseKnownStates(csv string) ([]string, error) {
	if strings.TrimSpace(csv) == "" {
		return nil, nil
	}
	parts := strings.Split(csv, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		if _, err := protocol.ParseHex32(p, "known-chain-states"); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, nil
}

// cachedPrefixLen returns how many leading chain links can be skipped because
// their output state (or a descendant state, such as leafBindingHash) is
// already cached by the caller/service.
func cachedPrefixLen(links []evm.ChainLinkStatement, known []string) int {
	for i := len(links) - 1; i >= 0; i-- {
		if slices.Contains(known, hex.EncodeToString(links[i].Link.OutStateHash[:])) {
			return i + 1
		}
	}
	return 0
}

func run(ctx context.Context, args []string, stdin io.Reader, stdout io.Writer) error {
	if len(args) < 1 {
		return fmt.Errorf("usage: nitro-proof witness-obs|witness-chain-link|prove|verify|serve [flags]")
	}
	mode := args[0]
	if mode == "serve" {
		return serveVerifier(ctx, args[1:])
	}
	flags := flag.NewFlagSet(mode, flag.ContinueOnError)
	bbPath := flags.String("bb", "bb", "Barretenberg CLI 6.0.0 executable")
	noirExec := flags.String("noir-execute", "noir-execute", "Noir 1.0.0 witness executor")
	obsCircuit := flags.String("obs-circuit", "", "compiled nitro_observation ACIR JSON")
	obsVK := flags.String("obs-vk", "", "nitro_observation verification key")
	obsVKPin := flags.String("obs-vk-sha256", "", "trusted SHA-256 of nitro_observation.vk")
	chainCircuit := flags.String("chain-circuit", "", "compiled nitro_chain ACIR JSON")
	chainVK := flags.String("chain-vk", "", "nitro_chain verification key")
	chainVKPin := flags.String("chain-vk-sha256", "", "trusted SHA-256 of nitro_chain.vk")
	linkIndex := flags.Int("link-index", 0, "chain link index (0..N-1) for witness-chain-link")
	policyPath := flags.String("policy", "", "caller-selected feed policy JSON file")
	measurementsPath := flags.String("measurements", "", "trusted Nitro release measurements JSON file")
	pcrsCSV := flags.String("pcrs", "", "comma-separated trusted PCR0,PCR1,PCR2")
	caPath := flags.String("ca", "", "expected HTTPS CA PEM file")
	caHashHex := flags.String("ca-hash", "", "expected SHA-256 of the HTTPS CA file")
	nitroRootPath := flags.String("nitro-root", "", "optional custom Nitro root PEM (defaults to AWS Root-G1)")
	challengeHex := flags.String("challenge", "", "expected nonzero 32-byte challenge in lowercase hex")
	knownStatesCSV := flags.String("known-chain-states", "", "comma-separated cached chain outStateHash / leafBindingHash digests (prove skips cached prefix)")
	chainCacheDir := flags.String("chain-cache-dir", "", "directory containing cached <outStateHash>.proof link files for verify")
	saveChainCache := flags.String("save-chain-cache", "", "directory to save verified <outStateHash>.proof link files during verify")
	abiOut := flags.String("abi-out", "", "write verified observation Ethereum ABI argument bytes to a file")

	var verifyOpts verifier.VerifyOptions
	flags.Uint64Var(&verifyOpts.MaxAgeMs, "max-age-ms", 60_000, "maximum live observation and source age")
	flags.Uint64Var(&verifyOpts.MaxSkewMs, "max-skew-ms", 0, "maximum future clock skew allowed by caller")
	flags.Uint64Var(&verifyOpts.CAActiveFromMs, "ca-active-from-ms", 0, "first trusted HTTPS CA timestamp")
	flags.Uint64Var(&verifyOpts.CARetireAtMs, "ca-retire-at-ms", 0, "first timestamp after HTTPS CA retirement")
	flags.Uint64Var(&verifyOpts.CADistrustFromMs, "ca-distrust-from-ms", 0, "earliest affected timestamp of a CA compromise")
	flags.BoolVar(&verifyOpts.Historical, "historical", false, "verify at the signed time")

	if err := flags.Parse(args[1:]); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return fmt.Errorf("unexpected positional arguments")
	}

	var nitroRoot *x509.Certificate
	var err error
	if *nitroRootPath != "" {
		rawRoot, err := protocol.ReadFileBounded(*nitroRootPath, 16<<10)
		if err != nil {
			return err
		}
		nitroRoot, _, err = protocol.ParseRootCertPEM(rawRoot)
		if err != nil {
			return err
		}
	} else {
		nitroRoot, _, err = protocol.ParseAWSNitroRoot()
		if err != nil {
			return err
		}
	}

	var res ZKObserveSuccess
	switch mode {
	case "witness-obs", "witness-chain-link", "prove":
		raw, err := protocol.ReadBounded(stdin, protocol.MaxEvidenceJSONBytes)
		if err != nil {
			return err
		}
		if _, err := protocol.DecodeObject(raw, &res.RawEvidence); err != nil {
			return err
		}
	case "verify":
		raw, err := protocol.ReadBounded(stdin, 4*proofLimit)
		if err != nil {
			return err
		}
		if _, err := protocol.DecodeObject(raw, &res); err != nil {
			return err
		}
	default:
		return fmt.Errorf("unknown operation %q", mode)
	}

	if mode == "witness-obs" {
		_, err := nitro.WriteObservationWitness(stdout, res.RawEvidence, nitroRoot)
		return err
	}
	if mode == "witness-chain-link" {
		st, err := evm.ExpectedObservation(res.RawEvidence, nitroRoot)
		if err != nil {
			return err
		}
		if *linkIndex < 0 || *linkIndex >= len(st.ChainLinks) {
			return fmt.Errorf("link-index %d out of range [0, %d)", *linkIndex, len(st.ChainLinks))
		}
		return nitro.WriteChainLinkWitness(stdout, st.ChainLinks[*linkIndex])
	}
	if (*abiOut != "" || *saveChainCache != "") && mode != "verify" {
		return fmt.Errorf("abi-out and save-chain-cache require verify")
	}
	if mode == "prove" && verifyOpts.Historical {
		return fmt.Errorf("live proving requires a freshness check")
	}
	if *policyPath == "" || (*caPath == "") == (*caHashHex == "") || (*measurementsPath == "") == (*pcrsCSV == "") {
		return fmt.Errorf("supply --policy, either --ca or --ca-hash, and either --measurements or --pcrs")
	}
	if *challengeHex != "" || !verifyOpts.Historical {
		verifyOpts.Challenge, err = protocol.ParseHex32(*challengeHex, "challenge")
		if err != nil || verifyOpts.Challenge == ([32]byte{}) {
			return fmt.Errorf("supply the caller's nonzero 32-byte challenge")
		}
	}

	if err := verifyPinnedFile(*obsVK, *obsVKPin, "obs-vk-sha256"); err != nil {
		return err
	}
	if err := verifyPinnedFile(*chainVK, *chainVKPin, "chain-vk-sha256"); err != nil {
		return err
	}
	if err := requireVersion(ctx, *bbPath, "6.0.0"); err != nil {
		return err
	}
	if mode == "prove" {
		if err := requireVersion(ctx, *noirExec, "noir-execute version = 1.0.0"); err != nil {
			return err
		}
	}

	verifyOpts.NitroRootCert = nitroRoot
	verifyOpts.RawPolicyJSON, err = protocol.ReadFileBounded(*policyPath, protocol.MaxPolicyBytes)
	if err != nil {
		return err
	}
	if *caPath != "" {
		rawCA, err := protocol.ReadFileBounded(*caPath, protocol.MaxCABundleBytes)
		if err != nil {
			return err
		}
		_, verifyOpts.ExpectedCaHash, _, err = protocol.ParsePinnedCertPool(rawCA)
		if err != nil {
			return err
		}
	} else {
		verifyOpts.ExpectedCaHash, err = protocol.ParseHex32(*caHashHex, "ca-hash")
		if err != nil {
			return err
		}
	}
	if *measurementsPath != "" {
		verifyOpts.ExpectedPCRs, err = verifier.LoadMeasurements(*measurementsPath)
	} else {
		verifyOpts.ExpectedPCRs, err = verifier.ParsePCRs(*pcrsCSV)
	}
	if err != nil {
		return err
	}
	verifyOpts.Response = res.RawEvidence
	verifyOpts.NowMs = uint64(time.Now().UnixMilli())

	summary, err := verifier.VerifyObservation(verifyOpts)
	if err != nil {
		return fmt.Errorf("raw observation verification: %w", err)
	}
	summaryBytes, err := json.Marshal(summary)
	if err != nil {
		return err
	}

	st, err := evm.ExpectedObservation(res.RawEvidence, nitroRoot)
	if err != nil {
		return err
	}
	obsPubBin, err := evm.EncodePublicInputsBinary(st.ObservationInputs[:], obsBitLimits)
	if err != nil {
		return err
	}

	policyHex := hex.EncodeToString(st.PolicyHash[:])
	resultHex := hex.EncodeToString(st.ResultHash[:])
	bindingHex := hex.EncodeToString(st.LeafBindingHash[:])

	dir, err := os.MkdirTemp("", "nanofetch-proof-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)

	if mode == "prove" {
		if *obsCircuit == "" || *chainCircuit == "" {
			return fmt.Errorf("prove requires --obs-circuit and --chain-circuit")
		}
		known, err := parseKnownStates(*knownStatesCSV)
		if err != nil {
			return err
		}

		var obsWitness bytes.Buffer
		if _, err := nitro.WriteObservationWitness(&obsWitness, res.RawEvidence, nitroRoot); err != nil {
			return err
		}
		obsProof, obsM, err := proveWithBB(ctx, *noirExec, *bbPath, *obsCircuit, *obsVK, dir, "observation", obsWitness.Bytes(), obsPubBin)
		if err != nil {
			return err
		}

		cachedCount := cachedPrefixLen(st.ChainLinks, known)
		chainLinks := make([]ChainLinkProof, len(st.ChainLinks))
		var chainDurationMs, chainPeakRSS int64
		var chainProofBytes int
		for i, linkStmt := range st.ChainLinks {
			link := linkStmt.Link
			lp := ChainLinkProof{
				InStateHash:  hex.EncodeToString(link.InStateHash[:]),
				OutStateHash: hex.EncodeToString(link.OutStateHash[:]),
				IsLeaf:       link.IsLeaf,
				ValidFromMs:  link.ValidFromMs,
				ValidUntilMs: link.ValidUntilMs,
				Cached:       i < cachedCount,
			}
			if !lp.Cached {
				var lw bytes.Buffer
				if err := nitro.WriteChainLinkWitness(&lw, linkStmt); err != nil {
					return err
				}
				pubBin, err := evm.EncodePublicInputsBinary(linkStmt.Inputs[:], chainLinkBitLimits)
				if err != nil {
					return err
				}
				pBytes, m, err := proveWithBB(ctx, *noirExec, *bbPath, *chainCircuit, *chainVK, dir, fmt.Sprintf("chain-%d", i), lw.Bytes(), pubBin)
				if err != nil {
					return err
				}
				lp.Proof = pBytes
				chainDurationMs += m.durationMs
				if m.peakRSSKiB > chainPeakRSS {
					chainPeakRSS = m.peakRSSKiB
				}
				chainProofBytes += m.proofBytes
			}
			chainLinks[i] = lp
		}
		if err := checkLiveAtDelivery(verifyOpts, time.Now()); err != nil {
			return err
		}

		fmt.Fprintf(os.Stderr,
			"nanofetch proof obs_duration_ms=%d obs_peak_rss_kib=%d obs_proof_bytes=%d chain_cached_links=%d/%d chain_duration_ms=%d chain_peak_rss_kib=%d chain_proof_bytes=%d\n",
			obsM.durationMs, obsM.peakRSSKiB, obsM.proofBytes,
			cachedCount, len(st.ChainLinks), chainDurationMs, chainPeakRSS, chainProofBytes,
		)

		res.EvidenceKind = "zk-nitro-v2"
		res.ProfileID = profileID
		res.ProtocolVersion = protocol.ProtocolVersion
		res.PolicyHash = policyHex
		res.ResultHash = resultHex
		res.LeafBindingHash = bindingHex
		res.ObservedAtMs = st.ObservedAtMs
		res.ValidFromMs = st.ValidFromMs
		res.ValidUntilMs = st.ValidUntilMs
		res.ObservationVkSHA256 = *obsVKPin
		res.ChainVkSHA256 = *chainVKPin
		res.ObservationPayload = st.ObservationPayload
		res.ObservationProof = obsProof
		res.ChainLinks = chainLinks
		res.Observation = json.RawMessage(summaryBytes)
		return json.NewEncoder(stdout).Encode(res)
	}

	// Verify mode
	if res.EvidenceKind != "zk-nitro-v2" || res.ProfileID != profileID || res.ProtocolVersion != protocol.ProtocolVersion ||
		res.ObservationVkSHA256 != *obsVKPin || res.ChainVkSHA256 != *chainVKPin ||
		len(res.ObservationProof) == 0 || len(res.ObservationProof) > proofLimit {
		return fmt.Errorf("wrong proof profile, protocol version, key pin, or proof size")
	}
	if res.PolicyHash != policyHex || res.ResultHash != resultHex || res.LeafBindingHash != bindingHex ||
		res.ObservedAtMs != st.ObservedAtMs || res.ValidFromMs != st.ValidFromMs || res.ValidUntilMs != st.ValidUntilMs ||
		!bytes.Equal(res.ObservationPayload, st.ObservationPayload) {
		return fmt.Errorf("response proof statement differs from verified observation")
	}
	if res.ObservedAtMs < res.ValidFromMs || res.ObservedAtMs > res.ValidUntilMs {
		return fmt.Errorf("observation timestamp outside certificate chain validity interval")
	}
	if len(res.ChainLinks) != len(st.ChainLinks) {
		return fmt.Errorf("expected %d chain links, got %d", len(st.ChainLinks), len(res.ChainLinks))
	}
	suppliedObs, err := protocol.ParseStrictJSON(res.Observation, protocol.DefaultJSONLimits)
	if err != nil {
		return fmt.Errorf("invalid observation JSON in response: %w", err)
	}
	verifiedObs, err := protocol.ParseStrictJSON(summaryBytes, protocol.DefaultJSONLimits)
	if err != nil {
		return err
	}
	if !reflect.DeepEqual(suppliedObs, verifiedObs) {
		return fmt.Errorf("observation differs from verified data")
	}

	// Verify observation proof with bb verify against independently computed public inputs.
	obsProofPath := filepath.Join(dir, "observation.proof")
	if err := os.WriteFile(obsProofPath, res.ObservationProof, 0600); err != nil {
		return err
	}
	if err := verifyWithBB(ctx, *bbPath, *obsVK, obsProofPath, obsPubBin, dir, "observation"); err != nil {
		return err
	}

	// Verify every chain link anchored at trusted root state through leafBindingHash.
	_, expectedRootState, err := verifier.RootCertState(nitroRoot)
	if err != nil {
		return err
	}
	if st.RootStateHash != expectedRootState {
		return fmt.Errorf("chain anchor does not match trusted Nitro root")
	}
	if *saveChainCache != "" {
		if err := os.MkdirAll(*saveChainCache, 0700); err != nil {
			return err
		}
	}

	for i, linkStmt := range st.ChainLinks {
		got := res.ChainLinks[i]
		wantIn := hex.EncodeToString(linkStmt.Link.InStateHash[:])
		wantOut := hex.EncodeToString(linkStmt.Link.OutStateHash[:])
		if got.InStateHash != wantIn || got.OutStateHash != wantOut || got.IsLeaf != linkStmt.Link.IsLeaf ||
			got.ValidFromMs != linkStmt.Link.ValidFromMs || got.ValidUntilMs != linkStmt.Link.ValidUntilMs {
			return fmt.Errorf("chain link %d statement mismatch", i)
		}
		proofBytes := got.Proof
		if got.Cached {
			if len(proofBytes) != 0 {
				return fmt.Errorf("cached chain link %d also has an inline proof", i)
			}
			if *chainCacheDir == "" {
				return fmt.Errorf("chain link %d proof omitted; supply --chain-cache-dir for cached link proofs", i)
			}
			cacheFile := filepath.Join(*chainCacheDir, wantOut+".proof")
			proofBytes, err = protocol.ReadFileBounded(cacheFile, proofLimit)
			if err != nil {
				return fmt.Errorf("read cached chain link %d (%s): %w", i, wantOut, err)
			}
		}
		if len(proofBytes) == 0 || len(proofBytes) > proofLimit {
			return fmt.Errorf("invalid chain link %d proof size", i)
		}
		pubBin, err := evm.EncodePublicInputsBinary(linkStmt.Inputs[:], chainLinkBitLimits)
		if err != nil {
			return err
		}
		linkProofPath := filepath.Join(dir, fmt.Sprintf("chain-%d.proof", i))
		if err := os.WriteFile(linkProofPath, proofBytes, 0600); err != nil {
			return err
		}
		if err := verifyWithBB(ctx, *bbPath, *chainVK, linkProofPath, pubBin, dir, fmt.Sprintf("chain-%d", i)); err != nil {
			return err
		}
		if *saveChainCache != "" {
			if err := os.WriteFile(filepath.Join(*saveChainCache, wantOut+".proof"), proofBytes, 0600); err != nil {
				return err
			}
		}
	}

	if err := checkLiveAtDelivery(verifyOpts, time.Now()); err != nil {
		return err
	}

	if *abiOut != "" {
		abiBytes, err := evm.EncodeObservationArguments(st.PolicyHash, st.ObservationPayload, res.ObservationProof, st.LeafBindingHash)
		if err != nil {
			return err
		}
		if err := os.WriteFile(*abiOut, abiBytes, 0600); err != nil {
			return err
		}
	}
	_, err = stdout.Write(append(summaryBytes, '\n'))
	return err
}

func main() {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if err := run(ctx, os.Args[1:], os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
