package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"

	"github.com/0xjimmy/nanofetch/packages/circuits/proof"
	"github.com/0xjimmy/nanofetch/packages/circuits/relation"
	"github.com/0xjimmy/nanofetch/packages/circuits/release"
	"github.com/0xjimmy/nanofetch/packages/circuits/statement"
	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
	"github.com/0xjimmy/nanofetch/packages/tee/verifier"
	"github.com/consensys/gnark-crypto/ecc"
	g16 "github.com/consensys/gnark/backend/groth16/bn254"
	"github.com/consensys/gnark/constraint"
	cs "github.com/consensys/gnark/constraint/bn254"
	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/frontend/cs/r1cs"
	"github.com/consensys/gnark/logger"
	"github.com/consensys/gnark/profile"
)

func compile(path string) error {
	system, err := frontend.Compile(ecc.BN254.ScalarField(), r1cs.NewBuilder, &relation.Circuit{}, frontend.WithCapacity(7500000))
	if err != nil {
		return err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0644)
	if err != nil {
		return err
	}
	if _, err = system.WriteTo(f); err != nil {
		f.Close()
		os.Remove(path)
		return err
	}
	if err = f.Close(); err != nil {
		os.Remove(path)
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(map[string]int{"constraints": system.GetNbConstraints(), "commitments": len(system.GetCommitments().(constraint.Groth16Commitments)), "publicInputs": system.GetNbPublicVariables() - 1})
}
func verify(args []string, in io.Reader, out io.Writer) error {
	flags := flag.NewFlagSet("verify", flag.ContinueOnError)
	vk := flags.String("vk", "", "verification key")
	pin := flags.String("vk-sha256", "", "trusted key digest")
	policy := flags.String("policy", "", "feed policy")
	meas := flags.String("measurements", "", "pinned measurements")
	ca := flags.String("ca-hash", "", "trusted CA digest")
	challenge := flags.String("challenge", "", "expected challenge")
	var opts verifier.VerifyOptions
	flags.Uint64Var(&opts.MaxAgeMs, "max-age-ms", 60000, "maximum age at consumption")
	flags.Uint64Var(&opts.MaxSkewMs, "max-skew-ms", 5000, "maximum clock skew")
	flags.Uint64Var(&opts.CAActiveFromMs, "ca-active-from-ms", 0, "first trusted CA timestamp")
	flags.Uint64Var(&opts.CARetireAtMs, "ca-retire-at-ms", 0, "first retired CA timestamp")
	flags.Uint64Var(&opts.CADistrustFromMs, "ca-distrust-from-ms", 0, "first distrusted CA timestamp")
	flags.BoolVar(&opts.Historical, "historical", false, "check at attestation time")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("unexpected verifier arguments")
	}
	digest, err := protocol.ParseHex32(*pin, "verification key")
	if err != nil {
		return err
	}
	raw, err := protocol.ReadFileBounded(*vk, 64<<10)
	if err != nil {
		return err
	}
	key, err := proof.LoadKey(raw, digest)
	if err != nil {
		return err
	}
	opts.RawPolicyJSON, err = protocol.ReadFileBounded(*policy, protocol.MaxPolicyBytes)
	if err != nil {
		return err
	}
	opts.ExpectedPCRs, err = verifier.LoadMeasurements(*meas)
	if err != nil {
		return err
	}
	opts.ExpectedCaHash, err = protocol.ParseHex32(*ca, "CA")
	if err != nil {
		return err
	}
	opts.Challenge, err = protocol.ParseHex32(*challenge, "challenge")
	if err != nil {
		return err
	}
	raw, err = protocol.ReadBounded(in, 16<<10)
	if err != nil {
		return err
	}
	e, err := statement.ParseEnvelope(raw)
	if err != nil {
		return err
	}
	opts.NowMs = uint64(time.Now().UnixMilli())
	summary, err := key.Verify(e, opts)
	if err != nil {
		return err
	}
	return json.NewEncoder(out).Encode(summary)
}
func worker(args []string) error {
	f := flag.NewFlagSet("worker", flag.ContinueOnError)
	dir := f.String("dir", os.Getenv("NANOFETCH_PROOF_DIR"), "authenticated release directory")
	pin := f.String("manifest-sha256", os.Getenv("NANOFETCH_MANIFEST_SHA256"), "manifest digest")
	sock := f.String("socket", "/run/nanofetch/prover.sock", "private Unix socket")
	if err := f.Parse(args); err != nil {
		return err
	}
	if f.NArg() != 0 || !filepath.IsAbs(*sock) {
		return errors.New("expected absolute socket path")
	}
	start := time.Now()
	system, pk, err := release.LoadProver(*dir, *pin)
	if err != nil {
		return err
	}
	manifest, err := release.ReadManifest(*dir, *pin)
	if err != nil {
		return err
	}
	vkPin, err := protocol.ParseHex32(manifest.Files["observation.vk"], "verification key")
	if err != nil {
		return err
	}
	keyBytes, err := protocol.ReadFileBounded(filepath.Join(*dir, "observation.vk"), 64<<10)
	if err != nil {
		return err
	}
	key, err := proof.LoadKey(keyBytes, vkPin)
	if err != nil {
		return err
	}
	return serveWorker(*sock, system, pk, key, start)
}

func serveWorker(socket string, system *cs.R1CS, pk *g16.ProvingKey, key *proof.Key, start time.Time) error {
	// systemd owns the private runtime directory and removes stale sockets on restart.
	ln, err := net.Listen("unix", socket)
	if err != nil {
		return err
	}
	defer ln.Close()
	if err := os.Chmod(socket, 0600); err != nil {
		return err
	}
	var busy atomic.Bool
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		if raw, err := os.ReadFile("/proc/self/status"); err == nil {
			for _, line := range strings.Split(string(raw), "\n") {
				if strings.HasPrefix(line, "VmHWM:") {
					words := strings.Fields(line)
					if len(words) == 3 && words[2] == "kB" {
						w.Header().Set("X-Worker-Peak-Rss-KiB", words[1])
					}
				}
			}
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /prove", func(w http.ResponseWriter, r *http.Request) {
		if !busy.CompareAndSwap(false, true) {
			http.Error(w, "prover busy", 429)
			return
		}
		defer busy.Store(false)
		b, err := protocol.ReadBounded(r.Body, protocol.MaxPolicyBytes+128<<10)
		if err != nil {
			http.Error(w, "invalid request size", 400)
			return
		}
		var job verifier.WorkerRequest
		if _, err := protocol.DecodeObject(b, &job); err != nil {
			http.Error(w, "invalid evidence", 400)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Minute)
		defer cancel()
		// gnark has no cancellation API. Exit to stop its CPU work. The service manager starts a fresh worker.
		stop := context.AfterFunc(ctx, func() { os.Exit(1) })
		defer stop()
		before := time.Now()
		e, err := proof.Prove(system, pk, job.Evidence)
		proveTime := time.Since(before)
		if err == nil {
			_, err = key.Verify(*e, verifier.VerifyOptions{RawPolicyJSON: job.Policy, ExpectedCaHash: job.CAHash, ExpectedPCRs: job.Measurements, Challenge: job.Challenge, NowMs: uint64(time.Now().UnixMilli()), MaxAgeMs: job.MaxAgeMs, MaxSkewMs: 5000})
		}
		if err != nil {
			log.Printf("proof failed: %v", err)
			http.Error(w, "proof failed", 422)
			return
		}
		log.Printf("proof verified: prove=%s verify=%s", proveTime, time.Since(before)-proveTime)
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(e)
	})
	log.Printf("prover ready after %s", time.Since(start))
	server := http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, IdleTimeout: 60 * time.Second}
	return server.Serve(ln)
}
func run(args []string) error {
	if len(args) > 0 {
		switch args[0] {
		case "compile":
			if len(args) == 2 || len(args) == 3 {
				if len(args) == 3 {
					p := profile.Start(profile.WithPath(args[2]), profile.WithoutOperations())
					defer p.Stop()
				}
				return compile(args[1])
			}
		case "finalize":
			if len(args) != 4 {
				return errors.New("usage: nitro-proof finalize TRANSCRIPT_DIR RECORD_SHA256 NEW_DIRECTORY")
			}
			return release.Finalize(args[1], args[2], args[3])
		case "phase2-contribute":
			if len(args) != 5 && len(args) != 6 {
				return errors.New("usage: nitro-proof phase2-contribute R1CS PTAU PTAU_SHA256 OUT_FILE [PREV_PHASE2]")
			}
			prev := ""
			if len(args) == 6 {
				prev = args[5]
			}
			digest, err := release.ContributePhase2(args[1], args[2], args[3], args[4], prev)
			if err != nil {
				return err
			}
			return json.NewEncoder(os.Stdout).Encode(map[string]string{"file": filepath.Base(args[4]), "sha256": digest})
		case "export":
			if len(args) != 4 {
				return errors.New("usage: nitro-proof export VK TRUSTED_SHA256 NEW_DIRECTORY")
			}
			pin, err := protocol.ParseHex32(args[2], "verification key")
			if err != nil {
				return err
			}
			raw, err := protocol.ReadFileBounded(args[1], 64<<10)
			if err != nil {
				return err
			}
			key, err := proof.LoadKey(raw, pin)
			if err != nil {
				return err
			}
			var contract, compact bytes.Buffer
			if err = key.Export(&contract, &compact); err != nil {
				return err
			}
			if err = os.Mkdir(args[3], 0755); err != nil {
				return err
			}
			if err = os.WriteFile(filepath.Join(args[3], "Verifier.sol"), contract.Bytes(), 0644); err != nil {
				return err
			}
			return os.WriteFile(filepath.Join(args[3], "compact.key"), compact.Bytes(), 0644)
		case "worker":
			return worker(args[1:])
		case "verify":
			return verify(args[1:], os.Stdin, os.Stdout)
		}
	}
	return fmt.Errorf("usage: nitro-proof compile FILE [CONSTRAINT_PROFILE] | phase2-contribute R1CS PTAU SHA256 OUT [PREV] | finalize DIRECTORY SHA256 OUTPUT | export VK SHA256 DIRECTORY | worker [flags] | verify [flags]")
}
func main() {
	logger.SetOutput(os.Stderr)
	if err := run(os.Args[1:]); err != nil {
		log.Fatal(err)
	}
}
