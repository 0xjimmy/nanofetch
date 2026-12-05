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
	"strings"
	"syscall"
	"time"

	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
)

// Each job uses a private temporary directory and a separate process group.
// Request cancellation kills the group. Linux also kills the direct CLI child
// if the parent dies. On EC2, systemd stops the service's process tree.
func (s *parentServer) prove(
	ctx context.Context,
	evidence *protocol.ObserveSuccess,
	policy, ca []byte,
	challenge string,
	knownChainStates []string,
) (json.RawMessage, error) {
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
	proveCtx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()

	args := []string{
		"prove",
		"--bb", artifact("bb"),
		"--noir-execute", artifact("noir-execute"),
		"--obs-circuit", artifact("nitro_observation.json"),
		"--obs-vk", artifact("nitro_observation.vk"),
		"--obs-vk-sha256", s.proofObsVkDigest,
		"--chain-circuit", artifact("nitro_chain.json"),
		"--chain-vk", artifact("nitro_chain.vk"),
		"--chain-vk-sha256", s.proofChainVk,
		"--measurements", s.measurementsPath,
		"--policy", policyPath,
		"--ca-hash", fmt.Sprintf("%x", protocol.ComputeCaBundleHash(ca)),
		"--challenge", challenge,
		"--max-age-ms", strconv.FormatUint(s.proofMaxAge, 10),
	}
	if len(knownChainStates) > 0 {
		args = append(args, "--known-chain-states", strings.Join(knownChainStates, ","))
	}

	cmd := exec.CommandContext(proveCtx, artifact("nitro-proof"), args...)
	cmd.Stdin = bytes.NewReader(raw)
	cmd.Stderr = os.Stderr
	cmd.Env = append(os.Environ(), "TMPDIR="+dir)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true, Pdeathsig: syscall.SIGKILL}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	cmd.WaitDelay = 2 * time.Second
	output, err := cmd.Output()
	if err != nil {
		if proveCtx.Err() != nil {
			return nil, proveCtx.Err()
		}
		return nil, err
	}
	if len(output) > 4<<20 || !json.Valid(output) {
		return nil, fmt.Errorf("invalid proof response")
	}
	return json.RawMessage(output), nil
}
