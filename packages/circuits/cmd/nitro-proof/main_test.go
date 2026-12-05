package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/0xjimmy/nanofetch/packages/circuits/evm"
	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
	"github.com/0xjimmy/nanofetch/packages/tee/verifier"
)

func TestParseKnownStatesAndCachedPrefix(t *testing.T) {
	h1 := strings.Repeat("a", 64)
	h2 := strings.Repeat("b", 64)
	got, err := parseKnownStates(h1 + "," + h2)
	if err != nil || len(got) != 2 || got[0] != h1 || got[1] != h2 {
		t.Fatalf("unexpected result: %v %v", got, err)
	}
	if _, err := parseKnownStates("not-hex"); err == nil {
		t.Fatal("accepted invalid hex state")
	}
}

func TestVerifyRejectsTamperedResponseFields(t *testing.T) {
	dir := t.TempDir()
	verifyBin := filepath.Join(dir, "verify-proof")
	if err := os.WriteFile(verifyBin, []byte("#!/bin/sh\nexit 0\n"), 0755); err != nil {
		t.Fatal(err)
	}
	obsVK := filepath.Join(dir, "observation.pkv")
	chainVK := filepath.Join(dir, "chain.pkv")
	if err := os.WriteFile(obsVK, []byte("obs-vk-bytes"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(chainVK, []byte("chain-vk-bytes"), 0600); err != nil {
		t.Fatal(err)
	}
	obsPin := sha256.Sum256([]byte("obs-vk-bytes"))
	chainPin := sha256.Sum256([]byte("chain-vk-bytes"))
	obsPinHex := hex.EncodeToString(obsPin[:])
	chainPinHex := hex.EncodeToString(chainPin[:])

	manifest, err := json.Marshal(profile{ID: profileID, Keys: map[string]string{
		"observation": obsPinHex, "chain": chainPinHex, "leaf-feed": obsPinHex,
	}, Selector: selector{Offsets: []int{0, 0, 0}, SHA256: strings.Repeat("0", 64)}})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "profile.json"), manifest, 0600); err != nil {
		t.Fatal(err)
	}
	releasePin := sha256.Sum256(manifest)

	fixtureBytes, err := os.ReadFile("../../../tee/verify/testdata/nitro-v2.json")
	if err != nil {
		t.Fatal(err)
	}
	var raw protocol.ObserveSuccess
	if err := json.Unmarshal(fixtureBytes, &raw); err != nil {
		t.Fatal(err)
	}
	st, err := evm.ExpectedObservation(raw, nil)
	if err != nil {
		t.Fatal(err)
	}
	policyBytes, err := os.ReadFile("../../../policies/feeds/hyperliquid-perp-btc-mark.json")
	if err != nil {
		t.Fatal(err)
	}
	root, _, err := protocol.ParseAWSNitroRoot()
	if err != nil {
		t.Fatal(err)
	}
	pcrs, err := verifier.LoadMeasurements("../../../tee/measurements.json")
	if err != nil {
		t.Fatal(err)
	}
	caHash, _ := protocol.ParseHex32("e356a5219f234da64b8589947e3a6f1ed9fc0906358c8d354d804bf3c0ff2f12", "ca")
	chal, _ := protocol.ParseHex32("39c13fc2ccace33f86ce3d808dc8756cfb34ba032ea368cca32f403d1351308d", "challenge")
	summary, err := verifier.VerifyObservation(verifier.VerifyOptions{
		Response:       raw,
		RawPolicyJSON:  policyBytes,
		ExpectedCaHash: caHash,
		NitroRootCert:  root,
		ExpectedPCRs:   pcrs,
		Challenge:      chal,
		Historical:     true,
	})
	if err != nil {
		t.Fatal(err)
	}
	summaryBytes, _ := json.Marshal(summary)

	links := make([]ChainLinkProof, len(st.ChainLinks))
	for i, l := range st.ChainLinks {
		links[i] = ChainLinkProof{
			InStateHash:  hex.EncodeToString(l.Link.InStateHash[:]),
			OutStateHash: hex.EncodeToString(l.Link.OutStateHash[:]),
			IsLeaf:       l.Link.IsLeaf,
			ValidFromMs:  l.Link.ValidFromMs,
			ValidUntilMs: l.Link.ValidUntilMs,
			Proof:        []byte("fake-link-proof"),
		}
	}

	// Verify prefix cache detection at both partial (zonal) and full (leaf) levels.
	if n := cachedPrefixLen(st.ChainLinks, []string{links[1].OutStateHash}); n != 2 {
		t.Fatalf("expected 2 cached links for zonal hit, got %d", n)
	}
	if n := cachedPrefixLen(st.ChainLinks, []string{links[3].OutStateHash}); n != 4 {
		t.Fatalf("expected 4 cached links for leaf hit, got %d", n)
	}

	base := ZKObserveSuccess{
		EvidenceKind:        "zk-nitro-v2",
		ProfileID:           profileID,
		ProtocolVersion:     protocol.ProtocolVersion,
		PolicyHash:          hex.EncodeToString(st.PolicyHash[:]),
		ResultHash:          hex.EncodeToString(st.ResultHash[:]),
		LeafBindingHash:     hex.EncodeToString(st.LeafBindingHash[:]),
		ObservedAtMs:        st.ObservedAtMs,
		ValidFromMs:         st.ValidFromMs,
		ValidUntilMs:        st.ValidUntilMs,
		ObservationVkSHA256: obsPinHex,
		ChainVkSHA256:       chainPinHex,
		ObservationPayload:  st.ObservationPayload,
		ObservationProof:    []byte("fake-obs-proof"),
		ChainLinks:          links,
		RawEvidence:         raw,
		Observation:         summaryBytes,
	}

	baseArgs := func(extra ...string) []string {
		args := []string{
			"verify", "--historical",
			"--release", dir, "--release-sha256", hex.EncodeToString(releasePin[:]),
			"--policy", "../../../policies/feeds/hyperliquid-perp-btc-mark.json",
			"--measurements", "../../../tee/measurements.json",
			"--ca-hash", "e356a5219f234da64b8589947e3a6f1ed9fc0906358c8d354d804bf3c0ff2f12",
			"--challenge", "39c13fc2ccace33f86ce3d808dc8756cfb34ba032ea368cca32f403d1351308d",
		}
		return append(args, extra...)
	}

	// Positive case + save-chain-cache + cached replay
	cacheDir := filepath.Join(dir, "chain-cache")
	abiOut := filepath.Join(dir, "obs.abi")
	rawJSON, _ := json.Marshal(base)
	var out bytes.Buffer
	if err := run(context.Background(), baseArgs("--save-chain-cache", cacheDir, "--abi-out", abiOut), bytes.NewReader(rawJSON), &out); err != nil {
		t.Fatalf("valid verify failed: %v", err)
	}
	cachedRes := base
	cachedLinks := make([]ChainLinkProof, len(links))
	for i, l := range links {
		l.Proof = nil
		l.Cached = true
		cachedLinks[i] = l
	}
	cachedRes.ChainLinks = cachedLinks
	cachedJSON, _ := json.Marshal(cachedRes)
	out.Reset()
	if err := run(context.Background(), baseArgs("--chain-cache-dir", cacheDir), bytes.NewReader(cachedJSON), &out); err != nil {
		t.Fatalf("cached chain verify failed: %v", err)
	}

	// CA distrust cutoff enforced in historical mode
	if err := run(context.Background(), baseArgs("--ca-distrust-from-ms", "1796434290163"), bytes.NewReader(rawJSON), &out); err == nil {
		t.Fatal("accepted observation at CA distrust cutoff")
	}

	cases := map[string]func(*ZKObserveSuccess){
		"wrong_policy_hash":    func(r *ZKObserveSuccess) { r.PolicyHash = strings.Repeat("0", 64) },
		"wrong_result_hash":    func(r *ZKObserveSuccess) { r.ResultHash = strings.Repeat("0", 64) },
		"wrong_leaf_binding":   func(r *ZKObserveSuccess) { r.LeafBindingHash = strings.Repeat("0", 64) },
		"wrong_vk_pin":         func(r *ZKObserveSuccess) { r.ObservationVkSHA256 = strings.Repeat("f", 64) },
		"wrong_profile":        func(r *ZKObserveSuccess) { r.ProfileID = "other" },
		"tampered_observation": func(r *ZKObserveSuccess) { r.Observation = json.RawMessage(`{"verified":true}`) },
		"missing_cached_link":  func(r *ZKObserveSuccess) { r.ChainLinks = cachedLinks },
		"truncated_chain":      func(r *ZKObserveSuccess) { r.ChainLinks = links[:3] },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			bad := base
			mutate(&bad)
			b, _ := json.Marshal(bad)
			if err := run(context.Background(), baseArgs(), bytes.NewReader(b), &bytes.Buffer{}); err == nil {
				t.Fatalf("accepted tampered response (%s)", name)
			}
		})
	}
}
