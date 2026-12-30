package main

import (
	"encoding/json"
	"errors"
	"os"
	"slices"
	"time"

	"github.com/0xjimmy/nanofetch/packages/circuits/proof"
	"github.com/0xjimmy/nanofetch/packages/circuits/relation"
	"github.com/consensys/gnark/backend/groth16"
)

// Reuse the same evidence for matched runs. Measure the first attempt separately.
func benchmark(s *server, vk groth16.VerifyingKey, count int, load time.Duration) error {
	if count < 100 || count > 100000 {
		return errors.New("expected 100..100000 warm attempts")
	}
	raw, err := input()
	if err != nil {
		return err
	}
	defer clear(raw)
	start := time.Now()
	_, w, session, err := s.prepare(raw)
	if err != nil {
		return err
	}
	defer func() { *w = relation.Circuit{} }()
	witnessTime := time.Since(start)
	attempts := make([]int64, count)
	var cold int64
	output := json.NewEncoder(os.Stdout)
	for i := 0; i <= count; i++ {
		t := time.Now()
		b, err := s.prover.Prove(w)
		if err != nil {
			return err
		}
		elapsed := time.Since(t).Microseconds()
		t = time.Now()
		if err = proof.Verify(vk, session.SessionID, b); err != nil {
			return err
		}
		verify := time.Since(t).Microseconds()
		if i == 0 {
			cold = elapsed
		} else {
			attempts[i-1] = elapsed
		}
		if err = output.Encode(map[string]any{"attempt": i, "proveAndVerifyUs": elapsed, "independentVerifyUs": verify, "proofBytes": len(b)}); err != nil {
			return err
		}
	}
	slices.Sort(attempts)
	return output.Encode(map[string]any{"manifestDigest": s.digest, "constraints": s.manifest.Proof.Constraints, "loadUs": load.Microseconds(), "witnessUs": witnessTime.Microseconds(), "firstUs": cold, "warmAttempts": count, "p50Us": attempts[(count-1)/2], "p95Us": attempts[(95*count-1)/100]})
}
