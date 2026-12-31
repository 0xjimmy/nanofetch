// Command nitro-prover compiles, qualifies and serves the registration circuit.
package main

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/0xjimmy/nanofetch/packages/circuits/proof"
	"github.com/0xjimmy/nanofetch/packages/circuits/relation"
	"github.com/0xjimmy/nanofetch/packages/circuits/release"
	"github.com/0xjimmy/nanofetch/packages/circuits/statement"
	"github.com/consensys/gnark-crypto/ecc"
	"github.com/consensys/gnark/constraint"
	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/frontend/cs/r1cs"
	"github.com/consensys/gnark/logger"
)

func compile(path string) error {
	cs, err := frontend.Compile(ecc.BLS12_381.ScalarField(), r1cs.NewBuilder, &relation.Circuit{}, frontend.WithCapacity(1<<22))
	if err != nil {
		return err
	}
	n := cs.GetNbConstraints()
	c := cs.GetCommitments().(constraint.Groth16Commitments)
	if n >= 1<<22 || ecc.NextPowerOfTwo(uint64(n)) != 1<<22 || cs.GetNbPublicVariables() != 3 ||
		len(c) != 1 || c[0].NbPublicCommitted != 0 || len(c[0].PublicAndCommitmentCommitted) != 0 || len(c[0].PrivateCommitted) == 0 {
		return errors.New("unexpected registration circuit shape")
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0644)
	if err != nil {
		return err
	}
	h := sha256.New()
	_, err = cs.WriteTo(io.MultiWriter(f, h))
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		os.Remove(path)
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(map[string]any{"constraints": n, "domainSize": 1 << 22, "publicInputs": 2, "commitments": 1, "committedWires": len(c[0].PrivateCommitted), "circuitSha256": fmt.Sprintf("%x", h.Sum(nil))})
}

func input() ([]byte, error) {
	raw, err := io.ReadAll(io.LimitReader(os.Stdin, maxRequest+1))
	if err != nil || len(raw) > maxRequest {
		return nil, errors.New("invalid input")
	}
	return raw, nil
}

func run(args []string) error {
	if len(args) == 0 {
		return errors.New("expected compile, phase1, phase2, finalize, manifest, check, prove, verify, benchmark or serve")
	}
	cmd := args[0]
	flags := flag.NewFlagSet(cmd, flag.ContinueOnError)
	dir := flags.String("dir", ".", "artifact directory")
	out := flags.String("out", "", "new file or finalize directory")
	pin := flags.String("manifest-digest", "", "trusted manifest digest with 0x prefix")
	ceremony := flags.String("ceremony-sha256", "", "trusted transcript SHA-256 without prefix")
	addr := flags.String("listen", "127.0.0.1:8081", "private listen address")
	count := flags.Int("attempts", 100, "warm benchmark iterations")
	if err := flags.Parse(args[1:]); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("unexpected arguments")
	}
	switch cmd {
	case "compile":
		if *out == "" {
			*out = "registration.r1cs"
		}
		return compile(*out)
	case "phase1":
		return release.ContributePhase1(*dir, *ceremony, *out)
	case "phase2":
		return release.ContributePhase2(*dir, *ceremony, *out)
	case "finalize":
		return release.Finalize(*dir, *ceremony, *out)
	case "manifest":
		return release.ExportManifest(*dir, os.Stdin, os.Stdout)
	case "check", "prove", "verify", "serve", "benchmark":
	default:
		return errors.New("unsupported command")
	}
	start := time.Now()
	m, err := release.ReadManifest(*dir, *pin)
	if err != nil {
		return err
	}
	if cmd == "check" {
		return m.CheckFiles(*dir)
	}
	vk, err := m.LoadVK(*dir)
	if err != nil {
		return err
	}
	if cmd == "verify" {
		raw, err := input()
		if err != nil {
			return err
		}
		var session statement.Session
		if err = json.Unmarshal(raw, &session); err != nil {
			return err
		}
		if err = session.Validate(m.DeploymentID, m.Collector.MaxTTL); err != nil {
			return err
		}
		if !m.AcceptsKeys(session.PublicKeys) || !m.Active(session.IssuedAtMs) || m.Revoked(statement.Hex(session.KeyHash[:])) {
			return errors.New("untrusted session")
		}
		return proof.Verify(vk, session.SessionID, session.RegistrationProof)
	}
	token := os.Getenv("NANOFETCH_PROVER_TOKEN")
	if cmd == "serve" && (token == "" || strings.ContainsAny(token, " \r\n\t")) {
		return errors.New("missing or invalid NANOFETCH_PROVER_TOKEN")
	}
	system, pk, err := m.LoadProver(*dir)
	if err != nil {
		return err
	}
	p, err := proof.NewProver(system, pk, vk)
	if err != nil {
		return err
	}
	defer p.Close()
	s := &server{manifest: m, digest: *pin, token: sha256.Sum256([]byte("Bearer " + token)), prover: p}
	if cmd == "prove" {
		raw, err := input()
		if err != nil {
			return err
		}
		defer clear(raw)
		_, w, session, err := s.prepare(raw)
		if err != nil {
			return err
		}
		defer func() { *w = relation.Circuit{} }()
		session.RegistrationProof, err = p.Prove(w)
		if err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(session)
	}
	if cmd == "benchmark" {
		return benchmark(s, vk, *count, time.Since(start))
	}
	srv := &http.Server{Addr: *addr, Handler: s, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 8192}
	return srv.ListenAndServe()
}

func main() {
	logger.Disable()
	if err := run(os.Args[1:]); err != nil {
		log.Fatal(err)
	}
}
