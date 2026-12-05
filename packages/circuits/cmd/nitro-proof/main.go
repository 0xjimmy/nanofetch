// nitro-proof generates and verifies ProveKit Spartan/WHIR proofs for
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

const profileID = "nitro-observation-v2-p384-spartan-whir-1"
const proofLimit = 2 << 20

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
	return runAt(ctx, args, stdin, stdout, time.Now)
}

func runAt(ctx context.Context, args []string, stdin io.Reader, stdout io.Writer, now func() time.Time) error {
	if len(args) < 1 {
		return fmt.Errorf("usage: nitro-proof witness-obs|witness-chain-link|check-release|prepare-chain|prove|verify [flags]")
	}
	mode := args[0]
	flags := flag.NewFlagSet(mode, flag.ContinueOnError)
	release := flags.String("release", "", "trusted ProveKit release directory")
	pin := flags.String("release-sha256", "", "independently trusted SHA-256 of profile.json")
	socket := flags.String("prover-socket", "", "optional local resident prover socket")
	linkIndex := flags.Int("link-index", 0, "chain link index (0..N-1) for witness-chain-link")
	policyPath := flags.String("policy", "", "caller-selected feed policy JSON file")
	measurementsPath := flags.String("measurements", "", "trusted Nitro release measurements JSON file")
	pcrsCSV := flags.String("pcrs", "", "comma-separated trusted PCR0,PCR1,PCR2")
	caPath := flags.String("ca", "", "expected HTTPS CA PEM file")
	caHashHex := flags.String("ca-hash", "", "expected SHA-256 of the HTTPS CA file")
	nitroRootPath := flags.String("nitro-root", "", "optional custom Nitro root PEM (defaults to AWS Root-G1)")
	challengeHex := flags.String("challenge", "", "expected nonzero 32-byte challenge in lowercase hex")
	knownStatesCSV := flags.String("known-chain-states", "", "comma-separated cached chain outStateHash / leafBindingHash digests (prove skips cached prefix)")
	chainCacheDir := flags.String("chain-cache-dir", "", "directory for reusable certificate proofs, scoped by chain verification key")
	saveChainCache := flags.String("save-chain-cache", "", "directory to save verified certificate proofs")
	abiOut := flags.String("abi-out", "", "export ABI argument bytes (transport only)")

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

	if mode == "prove" || mode == "verify" || mode == "check-release" || mode == "prepare-chain" {
		if *release == "" {
			return fmt.Errorf("supply --release")
		}
		absolute, err := filepath.Abs(*release)
		if err != nil {
			return err
		}
		*release = absolute
	}

	if mode == "check-release" {
		p, err := loadProfile(*release, *pin)
		if err != nil {
			return err
		}
		for _, name := range []string{"observation", "leaf-feed", "chain"} {
			if err := verifyPinnedFile(filepath.Join(*release, name+".pkv"), p.Keys[name], name); err != nil {
				return err
			}
		}
		return nil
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
	case "witness-obs", "witness-chain-link", "prepare-chain", "prove":
		raw, err := protocol.ReadBounded(stdin, protocol.MaxEvidenceJSONBytes)
		if err != nil {
			return err
		}
		if _, err := protocol.DecodeObject(raw, &res.RawEvidence); err != nil {
			return err
		}
	case "verify":
		raw, err := protocol.ReadBounded(stdin, protocol.MaxZKResponseBytes)
		if err != nil {
			return err
		}
		if _, err := protocol.DecodeObject(raw, &res); err != nil {
			return err
		}
	default:
		return fmt.Errorf("unknown operation %q", mode)
	}

	if mode == "prepare-chain" {
		if *chainCacheDir == "" {
			return fmt.Errorf("prepare-chain requires --chain-cache-dir")
		}
		profile, err := loadProfile(*release, *pin)
		if err != nil {
			return err
		}
		if err := verifyPinnedFile(filepath.Join(*release, "chain.pkv"), profile.Keys["chain"], "chain"); err != nil {
			return err
		}
		st, err := evm.ExpectedObservation(res.RawEvidence, nitroRoot)
		if err != nil {
			return err
		}
		cache := filepath.Join(*chainCacheDir, profile.Keys["chain"])
		if err := os.MkdirAll(cache, 0700); err != nil {
			return err
		}
		dir, err := os.MkdirTemp("", "nanofetch-prepare-chain-")
		if err != nil {
			return err
		}
		defer os.RemoveAll(dir)
		engine := backend{release: *release, socket: *socket}
		for i, link := range st.ChainLinks {
			if _, _, err := engine.chainProof(ctx, dir, i, cache, profile.Keys["chain"], link); err != nil {
				return err
			}
		}
		return nil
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

	p, err := loadProfile(*release, *pin)
	if err != nil {
		return err
	}
	engine := backend{release: *release, socket: *socket}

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
	verifyOpts.NowMs = uint64(now().UnixMilli())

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
	obsCircuit, err := p.Selector.circuit(res.RawEvidence)
	if err != nil {
		return err
	}
	for _, circuit := range []string{obsCircuit, "chain"} {
		if err := verifyPinnedFile(filepath.Join(*release, circuit+".pkv"), p.Keys[circuit], circuit); err != nil {
			return err
		}
	}
	obsInputs := nitro.Decimal(st.ObservationInputs[:])

	policyHex := hex.EncodeToString(st.PolicyHash[:])
	resultHex := hex.EncodeToString(st.ResultHash[:])
	bindingHex := hex.EncodeToString(st.LeafBindingHash[:])

	dir, err := os.MkdirTemp("", "nanofetch-proof-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)

	if mode == "prove" {
		known, err := parseKnownStates(*knownStatesCSV)
		if err != nil {
			return err
		}

		var obsWitness bytes.Buffer
		if _, err := nitro.WriteObservationWitness(&obsWitness, res.RawEvidence, nitroRoot); err != nil {
			return err
		}
		obsProof, obsTime, err := engine.prove(ctx, dir, "observation", obsCircuit, obsWitness.Bytes(), obsInputs)
		if err != nil {
			return err
		}

		cachedCount := cachedPrefixLen(st.ChainLinks, known)
		chainLinks := make([]ChainLinkProof, len(st.ChainLinks))
		var producerCache string
		if *chainCacheDir != "" && cachedCount < len(st.ChainLinks) {
			producerCache = filepath.Join(*chainCacheDir, p.Keys["chain"])
			if err := os.MkdirAll(producerCache, 0700); err != nil {
				return err
			}
		}
		var chainTime time.Duration
		var chainProofBytes, reusedLinks int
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
				start := time.Now()
				proof, reused, err := engine.chainProof(ctx, dir, i, producerCache, p.Keys["chain"], linkStmt)
				if err != nil {
					return err
				}
				lp.Proof = proof
				chainTime += time.Since(start)
				if reused {
					reusedLinks++
				}
				chainProofBytes += len(lp.Proof)
			}
			chainLinks[i] = lp
		}

		fmt.Fprintf(os.Stderr, "nanofetch proof circuit=%s obs_duration_ms=%d obs_proof_bytes=%d chain_cached_links=%d/%d chain_reused_links=%d chain_duration_ms=%d chain_proof_bytes=%d\n",
			obsCircuit, obsTime.Milliseconds(), len(obsProof), cachedCount, len(st.ChainLinks), reusedLinks, chainTime.Milliseconds(), chainProofBytes)

		res.EvidenceKind = "zk-nitro-v2"
		res.ProfileID = profileID
		res.ProtocolVersion = protocol.ProtocolVersion
		res.PolicyHash = policyHex
		res.ResultHash = resultHex
		res.LeafBindingHash = bindingHex
		res.ObservedAtMs = st.ObservedAtMs
		res.ValidFromMs = st.ValidFromMs
		res.ValidUntilMs = st.ValidUntilMs
		res.ObservationVkSHA256 = p.Keys[obsCircuit]
		res.ChainVkSHA256 = p.Keys["chain"]
		res.ObservationPayload = st.ObservationPayload
		res.ObservationProof = obsProof
		res.ChainLinks = chainLinks
		res.Observation = json.RawMessage(summaryBytes)
		return json.NewEncoder(stdout).Encode(res)
	}

	// Verify mode
	if res.EvidenceKind != "zk-nitro-v2" || res.ProfileID != profileID || res.ProtocolVersion != protocol.ProtocolVersion ||
		res.ObservationVkSHA256 != p.Keys[obsCircuit] || res.ChainVkSHA256 != p.Keys["chain"] ||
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

	// Verify the native proof against independently computed public inputs.
	obsProofPath := filepath.Join(dir, "observation.json")
	if err := os.WriteFile(obsProofPath, res.ObservationProof, 0600); err != nil {
		return err
	}
	if err := engine.verify(ctx, obsCircuit, obsProofPath, obsInputs); err != nil {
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
		if err := os.MkdirAll(filepath.Join(*saveChainCache, p.Keys["chain"]), 0700); err != nil {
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
		if len(proofBytes) == 0 {
			if !got.Cached || *chainCacheDir == "" {
				return fmt.Errorf("chain link %d proof omitted; supply --chain-cache-dir for cached link proofs", i)
			}
			cacheFile := filepath.Join(*chainCacheDir, p.Keys["chain"], wantOut+".proof")
			proofBytes, err = protocol.ReadFileBounded(cacheFile, proofLimit)
			if err != nil {
				return fmt.Errorf("read cached chain link %d (%s): %w", i, wantOut, err)
			}
		}
		if len(proofBytes) == 0 || len(proofBytes) > proofLimit {
			return fmt.Errorf("invalid chain link %d proof size", i)
		}
		linkProofPath := filepath.Join(dir, fmt.Sprintf("chain-%d.json", i))
		if err := os.WriteFile(linkProofPath, proofBytes, 0600); err != nil {
			return err
		}
		if err := engine.verify(ctx, "chain", linkProofPath, nitro.Decimal(linkStmt.Inputs[:])); err != nil {
			return err
		}
		if *saveChainCache != "" {
			if err := saveCachedProof(filepath.Join(*saveChainCache, p.Keys["chain"]), wantOut+".proof", proofBytes); err != nil {
				return err
			}
		}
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

	if !verifyOpts.Historical {
		verifyOpts.NowMs = uint64(now().UnixMilli())
		if _, err := verifier.VerifyObservation(verifyOpts); err != nil {
			return fmt.Errorf("observation at completion: %w", err)
		}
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
