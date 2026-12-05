//go:build barretenberg

package main

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/0xjimmy/nanofetch/packages/circuits/evm"
	"github.com/0xjimmy/nanofetch/packages/circuits/internal/nitro"
	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
	"github.com/0xjimmy/nanofetch/packages/tee/verifier"
)

// Exercises both Barretenberg UltraHonk circuits (nitro_chain per-link + nitro_observation)
// end to end on the archived AWS Nitro hardware observation, including external
// per-link cache reuse, ABI export, and negative proof/constraint rejections.
func TestArchivedObservationAndChainProofBB(t *testing.T) {
	release := os.Getenv("NANOFETCH_PROOF_RELEASE")
	if release == "" {
		release = "../../target/release"
	}
	bb := os.Getenv("BB_BIN")
	if bb == "" {
		bb = filepath.Join(release, "bb")
	}
	noirExec := os.Getenv("NOIR_EXECUTE_BIN")
	if noirExec == "" {
		noirExec = filepath.Join(release, "noir-execute")
	}

	obsCircuit := filepath.Join(release, "nitro_observation.json")
	chainCircuit := filepath.Join(release, "nitro_chain.json")
	obsVK := filepath.Join(release, "nitro_observation.vk")
	chainVK := filepath.Join(release, "nitro_chain.vk")

	obsPin, err := sha256FileHex(obsVK)
	if err != nil {
		t.Fatal(err)
	}
	chainPin, err := sha256FileHex(chainVK)
	if err != nil {
		t.Fatal(err)
	}

	rawBytes, err := os.ReadFile("../../../tee/verify/testdata/nitro-v2.json")
	if err != nil {
		t.Fatal(err)
	}
	var raw protocol.ObserveSuccess
	if err := json.Unmarshal(rawBytes, &raw); err != nil {
		t.Fatal(err)
	}

	policyPath := "../../../policies/feeds/hyperliquid-perp-btc-mark.json"
	measPath := "../../../tee/measurements.json"
	caHashHex := "e356a5219f234da64b8589947e3a6f1ed9fc0906358c8d354d804bf3c0ff2f12"
	challengeHex := "39c13fc2ccace33f86ce3d808dc8756cfb34ba032ea368cca32f403d1351308d"

	root, _, err := protocol.ParseAWSNitroRoot()
	if err != nil {
		t.Fatal(err)
	}
	policyBytes, err := os.ReadFile(policyPath)
	if err != nil {
		t.Fatal(err)
	}
	pcrs, err := verifier.LoadMeasurements(measPath)
	if err != nil {
		t.Fatal(err)
	}
	caHash, _ := protocol.ParseHex32(caHashHex, "ca")
	chal, _ := protocol.ParseHex32(challengeHex, "challenge")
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
	summaryBytes, err := json.Marshal(summary)
	if err != nil {
		t.Fatal(err)
	}

	var obsWitness bytes.Buffer
	st, err := nitro.WriteObservationWitness(&obsWitness, raw, root)
	if err != nil {
		t.Fatal(err)
	}
	obsPubBin, err := evm.EncodePublicInputsBinary(st.ObservationInputs[:], obsBitLimits)
	if err != nil {
		t.Fatal(err)
	}

	dir := t.TempDir()
	ctx := t.Context()

	obsProof, obsM, err := proveWithBB(ctx, noirExec, bb, obsCircuit, obsVK, dir, "observation", obsWitness.Bytes(), obsPubBin)
	if err != nil {
		t.Fatalf("prove observation: %v", err)
	}
	t.Logf("nitro_observation: wall=%dms peak_rss=%dKiB proof=%dB", obsM.durationMs, obsM.peakRSSKiB, obsM.proofBytes)

	chainLinks := make([]ChainLinkProof, len(st.ChainLinks))
	for i, linkStmt := range st.ChainLinks {
		var lw bytes.Buffer
		if err := nitro.WriteChainLinkWitness(&lw, linkStmt); err != nil {
			t.Fatal(err)
		}
		pubBin, err := evm.EncodePublicInputsBinary(linkStmt.Inputs[:], chainLinkBitLimits)
		if err != nil {
			t.Fatal(err)
		}
		lp, m, err := proveWithBB(ctx, noirExec, bb, chainCircuit, chainVK, dir, fmt.Sprintf("chain-%d", i), lw.Bytes(), pubBin)
		if err != nil {
			t.Fatalf("prove chain link %d: %v", i, err)
		}
		t.Logf("nitro_chain[%d] (isLeaf=%t): wall=%dms peak_rss=%dKiB proof=%dB", i, linkStmt.Link.IsLeaf, m.durationMs, m.peakRSSKiB, m.proofBytes)
		chainLinks[i] = ChainLinkProof{
			InStateHash:  hex.EncodeToString(linkStmt.Link.InStateHash[:]),
			OutStateHash: hex.EncodeToString(linkStmt.Link.OutStateHash[:]),
			IsLeaf:       linkStmt.Link.IsLeaf,
			ValidFromMs:  linkStmt.Link.ValidFromMs,
			ValidUntilMs: linkStmt.Link.ValidUntilMs,
			Proof:        lp,
		}
	}

	resp := ZKObserveSuccess{
		EvidenceKind:        "zk-nitro-v2",
		ProfileID:           profileID,
		ProtocolVersion:     protocol.ProtocolVersion,
		PolicyHash:          hex.EncodeToString(st.PolicyHash[:]),
		ResultHash:          hex.EncodeToString(st.ResultHash[:]),
		LeafBindingHash:     hex.EncodeToString(st.LeafBindingHash[:]),
		ObservedAtMs:        st.ObservedAtMs,
		ValidFromMs:         st.ValidFromMs,
		ValidUntilMs:        st.ValidUntilMs,
		ObservationVkSHA256: obsPin,
		ChainVkSHA256:       chainPin,
		ObservationPayload:  st.ObservationPayload,
		ObservationProof:    obsProof,
		ChainLinks:          chainLinks,
		RawEvidence:         raw,
		Observation:         summaryBytes,
	}

	verifyArgs := func(extra ...string) []string {
		args := []string{
			"verify", "--historical",
			"--bb", bb,
			"--obs-vk", obsVK, "--obs-vk-sha256", obsPin,
			"--chain-vk", chainVK, "--chain-vk-sha256", chainPin,
			"--policy", policyPath,
			"--measurements", measPath,
			"--ca-hash", caHashHex,
			"--challenge", challengeHex,
		}
		return append(args, extra...)
	}

	// 1. Full verify + populate external chain link cache + export EVM ABI arguments.
	cacheDir := filepath.Join(dir, "chain-cache")
	obsABI := filepath.Join(dir, "obs.abi")
	respJSON, _ := json.Marshal(resp)
	var out bytes.Buffer
	if err := run(ctx, verifyArgs("--save-chain-cache", cacheDir, "--abi-out", obsABI), bytes.NewReader(respJSON), &out); err != nil {
		t.Fatalf("full verify failed: %v", err)
	}

	// 2. Cached-chain verification (all 4 chain link proofs omitted from response, loaded from cacheDir).
	cachedLinks := make([]ChainLinkProof, len(chainLinks))
	for i, l := range chainLinks {
		l.Proof = nil
		l.Cached = true
		cachedLinks[i] = l
	}
	cachedResp := resp
	cachedResp.ChainLinks = cachedLinks
	cachedJSON, _ := json.Marshal(cachedResp)
	out.Reset()
	if err := run(ctx, verifyArgs("--chain-cache-dir", cacheDir), bytes.NewReader(cachedJSON), &out); err != nil {
		t.Fatalf("cached chain verify failed: %v", err)
	}

	// 3. Negative cryptographic checks against real bb verify.
	badObsProof := bytes.Clone(obsProof)
	badObsProof[len(badObsProof)-1] ^= 1
	badObsResp := resp
	badObsResp.ObservationProof = badObsProof
	badObsJSON, _ := json.Marshal(badObsResp)
	if err := run(ctx, verifyArgs(), bytes.NewReader(badObsJSON), &bytes.Buffer{}); err == nil {
		t.Fatal("bb verify accepted corrupted observation proof")
	}

	badLinks := append([]ChainLinkProof(nil), chainLinks...)
	badLinks[3].Proof = bytes.Clone(chainLinks[3].Proof)
	badLinks[3].Proof[len(badLinks[3].Proof)-1] ^= 1
	badChainResp := resp
	badChainResp.ChainLinks = badLinks
	badChainJSON, _ := json.Marshal(badChainResp)
	if err := run(ctx, verifyArgs(), bytes.NewReader(badChainJSON), &bytes.Buffer{}); err == nil {
		t.Fatal("bb verify accepted corrupted leaf chain link proof")
	}

	// 4. Negative public-input checks directly against bb verify (wrong policyHash & wrong observedAtMs).
	obsProofFile := filepath.Join(dir, "neg-obs.proof")
	if err := os.WriteFile(obsProofFile, obsProof, 0600); err != nil {
		t.Fatal(err)
	}
	wrongPolicyPub := bytes.Clone(obsPubBin)
	wrongPolicyPub[31] ^= 1
	if err := verifyWithBB(ctx, bb, obsVK, obsProofFile, wrongPolicyPub, dir, "wrong-policy"); err == nil {
		t.Fatal("bb verify accepted observation proof with wrong policyHash")
	}
	wrongTimePub := bytes.Clone(obsPubBin)
	wrongTimePub[len(wrongTimePub)-1] ^= 1
	if err := verifyWithBB(ctx, bb, obsVK, obsProofFile, wrongTimePub, dir, "wrong-time"); err == nil {
		t.Fatal("bb verify accepted observation proof with wrong observedAtMs")
	}

	// 5. Negative witness constraint check (flip public observedAtMs in Prover.toml).
	observedAt := binary.BigEndian.Uint64(obsPubBin[len(obsPubBin)-8:])
	old := []byte(fmt.Sprintf(`"%d"`, observedAt))
	badToml := bytes.Replace(obsWitness.Bytes(), old, []byte(fmt.Sprintf(`"%d"`, observedAt+1)), 1)
	if bytes.Equal(badToml, obsWitness.Bytes()) {
		t.Fatal("test did not change the public observedAtMs witness")
	}
	badTomlPath := filepath.Join(dir, "bad-obs.toml")
	if err := os.WriteFile(badTomlPath, badToml, 0600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(ctx, noirExec, "--artifact-path", obsCircuit, "--prover-file", badTomlPath)
	if output, err := cmd.CombinedOutput(); err == nil || !bytes.Contains(output, []byte("Cannot satisfy constraint")) {
		t.Fatalf("noir-execute did not reject tampered observedAtMs by constraint: %v\n%s", err, output)
	}
}
