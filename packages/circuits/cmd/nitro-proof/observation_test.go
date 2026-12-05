//go:build provekit

package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/0xjimmy/nanofetch/packages/circuits/internal/nitro"
	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
)

// Exercise the full circuit without AWS. The archived evidence and statement
// are fixed. Use keys from the same prepared release for both operations.
func TestArchivedObservationProof(t *testing.T) {
	release := os.Getenv("NANOFETCH_PROOF_RELEASE")
	if release == "" {
		release = "../../target/release"
	}
	backend := os.Getenv("PROVEKIT_CLI")
	if backend == "" {
		backend = "provekit-cli"
	}
	dir := t.TempDir()
	input := filepath.Join(dir, "Prover.toml")
	proof := filepath.Join(dir, "observation.np")
	verifier := filepath.Join(release, "observation.pkv")
	prove := []string{"prove", "-p", filepath.Join(release, "observation.pkp"), "-i", input, "-o", proof}

	var evidence protocol.ObserveSuccess
	var expected []string
	for path, dst := range map[string]any{
		"../../../tee/verify/testdata/nitro-v2.json": &evidence,
		"../../testdata/public-inputs.json":          &expected,
	} {
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(data, dst); err != nil {
			t.Fatal(err)
		}
	}
	var witness bytes.Buffer
	if _, err := nitro.WriteWitness(&witness, evidence); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(input, witness.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	run := func(args ...string) []byte {
		t.Helper()
		cmd := exec.CommandContext(t.Context(), backend, args...)
		cmd.Stderr = os.Stderr
		output, err := cmd.Output()
		if err != nil {
			t.Fatal(err)
		}
		return output
	}
	run(prove...)
	run("verify", "-v", verifier, "--proof", proof)
	if err := checkInputs(run("show-inputs", verifier, proof), expected); err != nil {
		t.Fatal(err)
	}

	// Change only the public time. Keep the signed document and signature intact.
	timeField, err := json.Marshal(expected[11])
	if err != nil || bytes.Count(witness.Bytes(), timeField) != 1 {
		t.Fatal("expected one public observation time in the witness")
	}
	changed := bytes.Replace(witness.Bytes(), timeField, []byte(`"0"`), 1)
	if err := os.WriteFile(input, changed, 0600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(t.Context(), backend, prove...)
	output, err := cmd.CombinedOutput()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || !bytes.Contains(output, []byte("Cannot satisfy constraint")) {
		t.Fatalf("expected an unsatisfied time constraint, got %v\n%s", err, output)
	}
}
