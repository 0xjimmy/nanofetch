package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"syscall"
	"time"

	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
)

// The parent starts one native prover per host. A job gets a private directory
// for its policy and witnesses. All processes inherit the job's process group.
func (s *parentServer) prove(ctx context.Context, evidence *protocol.ObserveSuccess, policy, ca []byte, challenge string) (json.RawMessage, error) {
	dir, err := os.MkdirTemp("", "nanofetch-job-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	policyPath := filepath.Join(dir, "policy.json")
	if err := os.WriteFile(policyPath, policy, 0600); err != nil {
		return nil, err
	}
	raw, err := json.Marshal(evidence)
	if err != nil {
		return nil, err
	}
	artifact := func(name string) string { return filepath.Join(s.proofDir, name) }
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, artifact("nitro-proof"), "prove",
		"--backend", artifact("provekit-cli"), "--raw-verifier", artifact("nanofetch-verify"),
		"--pk", artifact("observation.pkp"), "--vk", artifact("observation.pkv"),
		"--vk-sha256", s.proofKeyDigest, "--measurements", artifact("measurements.json"),
		"--policy", policyPath, "--ca-hash", fmt.Sprintf("%x", protocol.ComputeCaBundleHash(ca)),
		"--challenge", challenge, "--max-age-ms", strconv.FormatUint(s.proofMaxAge, 10))
	cmd.Stdin = bytes.NewReader(raw)
	cmd.Stderr = os.Stderr
	cmd.Env = append(os.Environ(), "TMPDIR="+dir)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	cmd.WaitDelay = 2 * time.Second
	output, err := cmd.Output()
	if err != nil {
		return nil, err
	}
	if len(output) > 16<<20 || !json.Valid(output) {
		return nil, fmt.Errorf("invalid proof response")
	}
	return json.RawMessage(output), nil
}
