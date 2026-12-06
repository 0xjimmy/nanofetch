//go:build qualification

package main

import (
	"bytes"
	"crypto/sha256"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/0xjimmy/nanofetch/packages/circuits/proof"
	"github.com/0xjimmy/nanofetch/packages/circuits/relation"
	"github.com/consensys/gnark-crypto/ecc"
	g16 "github.com/consensys/gnark/backend/groth16/bn254"
	cs "github.com/consensys/gnark/constraint/bn254"
	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/frontend/cs/r1cs"
)

// Serve the actual worker with disposable parameters on an isolated qualification host.
func TestLiveWorker(t *testing.T) {
	dir := os.Getenv("NANOFETCH_LIVE_TEST_DIR")
	if dir == "" {
		t.Skip("set NANOFETCH_LIVE_TEST_DIR to start a disposable worker")
	}
	if !filepath.IsAbs(dir) {
		t.Fatal("expected an absolute path for the new test directory")
	}
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	system, err := frontend.Compile(ecc.BN254.ScalarField(), r1cs.NewBuilder, &relation.Circuit{}, frontend.WithCapacity(7500000))
	if err != nil {
		t.Fatal(err)
	}
	var pk g16.ProvingKey
	var vk g16.VerifyingKey
	if err := g16.Setup(system.(*cs.R1CS), &pk, &vk); err != nil {
		t.Fatal(err)
	}
	var raw bytes.Buffer
	if _, err := vk.WriteTo(&raw); err != nil {
		t.Fatal(err)
	}
	pin := sha256.Sum256(raw.Bytes())
	key, err := proof.LoadKey(raw.Bytes(), pin)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "observation.vk"), raw.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	t.Logf("disposable VK sha256=%x", pin)
	if err := serveWorker(filepath.Join(dir, "worker.sock"), system.(*cs.R1CS), &pk, key, start); err != nil {
		t.Fatal(err)
	}
}
