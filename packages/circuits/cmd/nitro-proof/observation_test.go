//go:build provekit

package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

// Prepare the release from the signed fixture before running this test.
func TestServiceProof(t *testing.T) {
	release := os.Getenv("NANOFETCH_PROOF_RELEASE")
	if release == "" {
		release = "../../target/release"
	}
	release, err := filepath.Abs(release)
	if err != nil {
		t.Fatal(err)
	}
	pin, err := sha256FileHex(filepath.Join(release, "profile.json"))
	if err != nil {
		t.Fatal(err)
	}
	p, err := loadProfile(release, pin)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile("../../../tee/verify/testdata/nitro-v2.json")
	if err != nil {
		t.Fatal(err)
	}
	dir, err := os.MkdirTemp("", "nf-pq-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	socket := filepath.Join(dir, "worker.sock")
	ctx, cancel := context.WithCancel(t.Context())
	worker := exec.CommandContext(ctx, filepath.Join(release, "prove-worker"), "--serve", release, socket)
	worker.Stderr = os.Stderr
	if err := worker.Start(); err != nil {
		cancel()
		t.Fatal(err)
	}
	defer func() { cancel(); _ = worker.Wait() }()
	deadline := time.Now().Add(time.Minute)
	for {
		conn, err := net.Dial("unix", socket)
		if err == nil {
			conn.Close()
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("worker startup timeout")
		}
		time.Sleep(50 * time.Millisecond)
	}
	args := []string{"--release", release, "--release-sha256", pin, "--prover-socket", socket,
		"--policy", "../../../policies/feeds/hyperliquid-perp-btc-mark.json",
		"--measurements", "../../../tee/measurements.json",
		"--ca-hash", "e356a5219f234da64b8589947e3a6f1ed9fc0906358c8d354d804bf3c0ff2f12",
		"--challenge", "39c13fc2ccace33f86ce3d808dc8756cfb34ba032ea368cca32f403d1351308d"}
	call := func(mode string, input []byte, extra ...string) ([]byte, error) {
		var out bytes.Buffer
		argv := append([]string{mode}, args...)
		err := runAt(ctx, append(argv, extra...), bytes.NewReader(input), &out, func() time.Time { return time.UnixMilli(1796434290163) })
		return out.Bytes(), err
	}
	cache := filepath.Join(dir, "consumer")
	cold, err := call("prove", raw, "--chain-cache-dir", filepath.Join(dir, "producer"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := call("verify", cold, "--save-chain-cache", cache); err != nil {
		t.Fatal(err)
	}
	var envelope ZKObserveSuccess
	if err := json.Unmarshal(cold, &envelope); err != nil {
		t.Fatal(err)
	}
	if envelope.ObservationVkSHA256 != p.Keys["leaf-feed"] || len(envelope.ChainLinks) != 4 {
		t.Fatal("expected the specialized observation and four chain proofs")
	}
	for i, link := range envelope.ChainLinks {
		prepared, err := os.ReadFile(filepath.Join(release, "prepared-chain", p.Keys["chain"], link.OutStateHash+".proof"))
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(prepared, link.Proof) {
			t.Fatalf("first request recomputed prepared certificate %d", i)
		}
	}
	started := time.Now()
	warm, err := call("prove", raw, "--known-chain-states", envelope.LeafBindingHash)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("warm prove command: %d ms, %d response bytes", time.Since(started).Milliseconds(), len(warm))
	// Decode into a fresh value because encoding/json preserves omitted fields.
	var cached ZKObserveSuccess
	if err := json.Unmarshal(warm, &cached); err != nil {
		t.Fatal(err)
	}
	for _, link := range cached.ChainLinks {
		if !link.Cached || len(link.Proof) != 0 {
			t.Fatal("expected omitted chain proof")
		}
	}
	if _, err := call("verify", warm, "--chain-cache-dir", cache); err != nil {
		t.Fatal(err)
	}
	if _, err := call("verify", warm); err == nil {
		t.Fatal("accepted missing cache")
	}
	// Change a byte of the cryptographic transcript while keeping the proof JSON valid.
	old := []byte(`"narg_string":"`)
	i := bytes.Index(cached.ObservationProof, old)
	if i < 0 {
		t.Fatal("missing proof transcript")
	}
	i += len(old)
	if cached.ObservationProof[i] == 'A' {
		cached.ObservationProof[i] = 'B'
	} else {
		cached.ObservationProof[i] = 'A'
	}
	bad, err := json.Marshal(cached)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := call("verify", bad, "--chain-cache-dir", cache); err == nil {
		t.Fatal("accepted a modified proof")
	}
	// A release prepared for another signed template must use the generic key.
	fallback := t.TempDir()
	for _, name := range []string{"observation.pkp", "observation.pkv", "chain.pkv", "prove-worker", "verify-proof"} {
		if err := os.Symlink(filepath.Join(release, name), filepath.Join(fallback, name)); err != nil {
			t.Fatal(err)
		}
	}
	p.Selector.SHA256 = p.Keys["chain"]
	manifest, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(fallback, "profile.json"), manifest, 0600); err != nil {
		t.Fatal(err)
	}
	changeRelease := []string{"--release", fallback, "--release-sha256", fmt.Sprintf("%x", sha256.Sum256(manifest)), "--prover-socket", ""}
	// The caller has no cache. The producer should return the four cached proofs byte for byte.
	proveArgs := append(append([]string{}, changeRelease...), "--chain-cache-dir", filepath.Join(dir, "producer"))
	generic, err := call("prove", raw, proveArgs...)
	if err != nil {
		t.Fatal(err)
	}
	var rotated ZKObserveSuccess
	if err := json.Unmarshal(generic, &rotated); err != nil {
		t.Fatal(err)
	}
	if rotated.ObservationVkSHA256 != p.Keys["observation"] || len(rotated.ChainLinks) != len(envelope.ChainLinks) {
		t.Fatal("generic release selected the wrong circuit or chain")
	}
	for i, link := range rotated.ChainLinks {
		if link.Cached || !bytes.Equal(link.Proof, envelope.ChainLinks[i].Proof) {
			t.Fatalf("producer failed to reuse chain link %d", i)
		}
	}
	if _, err := call("verify", generic, changeRelease...); err != nil {
		t.Fatal(err)
	}
}
