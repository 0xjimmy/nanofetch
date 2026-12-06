package main

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
	"github.com/0xjimmy/nanofetch/packages/tee/verifier"
)

type verificationRequest struct {
	Evidence   json.RawMessage `json:"evidence"`
	Policy     json.RawMessage `json:"policy"`
	CaHash     string          `json:"caHash"`
	Challenge  string          `json:"challenge"`
	Historical bool            `json:"historical,omitempty"`
}

func serveVerifier(ctx context.Context, args []string) error {
	flags := flag.NewFlagSet("serve", flag.ContinueOnError)
	listen := flags.String("listen", "127.0.0.1:8791", "local verifier HTTP address")
	release := flags.String("proof-release", os.Getenv("NANOFETCH_PROOF_RELEASE"), "trusted BB proof release directory")
	meas := flags.String("measurements", os.Getenv("NANOFETCH_MEASUREMENTS"), "trusted Nitro release measurements file")
	obsPin := flags.String("obs-vk-sha256", os.Getenv("NANOFETCH_BB_OBSERVATION_VK_SHA256"), "trusted observation key digest")
	chainPin := flags.String("chain-vk-sha256", os.Getenv("NANOFETCH_BB_CHAIN_VK_SHA256"), "trusted chain key digest")
	allowedCA := flags.String("trusted-ca-hashes", os.Getenv("TRUSTED_CA_HASHES"), "trusted HTTPS CA SHA-256 digests")
	maxAge := flags.Uint64("max-age-ms", 360_000, "maximum live observation age")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 || *release == "" || *meas == "" || *maxAge == 0 {
		return errors.New("supply a proof release, approved measurements, and a positive maximum age")
	}
	token := os.Getenv("NANOFETCH_BB_VERIFIER_TOKEN")
	if token == "" {
		return errors.New("set NANOFETCH_BB_VERIFIER_TOKEN")
	}
	ca := make(map[string]bool)
	for _, value := range strings.Split(*allowedCA, ",") {
		digest := strings.TrimSpace(value)
		if _, err := protocol.ParseHex32(digest, "trusted CA hash"); err != nil {
			return err
		}
		ca[digest] = true
	}
	if _, err := verifier.LoadMeasurements(*meas); err != nil {
		return err
	}
	bb := filepath.Join(*release, "bb")
	obsVK := filepath.Join(*release, "nitro_observation.vk")
	chainVK := filepath.Join(*release, "nitro_chain.vk")
	if err := requireVersion(ctx, bb, "6.0.0"); err != nil {
		return err
	}
	if err := verifyPinnedFile(obsVK, *obsPin, "obs-vk-sha256"); err != nil {
		return err
	}
	if err := verifyPinnedFile(chainVK, *chainPin, "chain-vk-sha256"); err != nil {
		return err
	}

	mux := http.NewServeMux()
	jobs := make(chan struct{}, 4)
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		if subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+token)) != 1 {
			http.Error(w, "verifier authorization required", http.StatusUnauthorized)
			return
		}
		info, err := os.Stat(bb)
		if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0100 == 0 {
			http.Error(w, "bb verifier binary unavailable", http.StatusServiceUnavailable)
			return
		}
		dir, err := os.MkdirTemp("", "nanofetch-health-")
		if err != nil {
			http.Error(w, "verifier temp storage unavailable", http.StatusServiceUnavailable)
			return
		}
		_ = os.RemoveAll(dir)
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":       true,
			"busy":     len(jobs),
			"capacity": cap(jobs),
		})
	})
	mux.HandleFunc("POST /verify", func(w http.ResponseWriter, r *http.Request) {
		if subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+token)) != 1 {
			http.Error(w, "verifier authorization required", http.StatusUnauthorized)
			return
		}
		select {
		case jobs <- struct{}{}:
			defer func() { <-jobs }()
		default:
			http.Error(w, "verifier busy", http.StatusServiceUnavailable)
			return
		}
		body, err := protocol.ReadBounded(r.Body, 4*proofLimit+protocol.MaxPolicyBytes)
		var req verificationRequest
		if err != nil {
			http.Error(w, "verification request too large", http.StatusBadRequest)
			return
		}
		if _, err := protocol.DecodeObject(body, &req); err != nil || len(req.Policy) == 0 || !ca[req.CaHash] {
			http.Error(w, "invalid verification request or untrusted CA hash", http.StatusUnprocessableEntity)
			return
		}
		if challenge, err := protocol.ParseHex32(req.Challenge, "challenge"); err != nil || challenge == ([32]byte{}) {
			http.Error(w, "a nonzero challenge is required", http.StatusUnprocessableEntity)
			return
		}
		dir, err := os.MkdirTemp("", "nanofetch-verify-")
		if err != nil {
			http.Error(w, "verifier unavailable", http.StatusServiceUnavailable)
			return
		}
		defer os.RemoveAll(dir)
		path := filepath.Join(dir, "policy.json")
		if err := os.WriteFile(path, req.Policy, 0600); err != nil {
			http.Error(w, "verifier unavailable", http.StatusServiceUnavailable)
			return
		}
		args := []string{"verify", "--bb", bb,
			"--obs-vk", obsVK, "--obs-vk-sha256", *obsPin,
			"--chain-vk", chainVK, "--chain-vk-sha256", *chainPin,
			"--measurements", *meas, "--policy", path, "--ca-hash", req.CaHash,
			"--challenge", req.Challenge, "--max-age-ms", strconv.FormatUint(*maxAge, 10), "--max-skew-ms", "5000",
		}
		if req.Historical {
			args = append(args, "--historical")
		}
		verifyCtx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
		defer cancel()
		var result bytes.Buffer
		if err := run(verifyCtx, args, bytes.NewReader(req.Evidence), &result); err != nil {
			log.Printf("verification failed: %v", err)
			if verifyCtx.Err() != nil {
				http.Error(w, "verifier timed out", http.StatusGatewayTimeout)
				return
			}
			http.Error(w, "proof verification failed", http.StatusUnprocessableEntity)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(result.Bytes())
	})
	srv := &http.Server{
		Addr: *listen, Handler: mux, ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout: 10 * time.Second, WriteTimeout: 35 * time.Second, IdleTimeout: 30 * time.Second,
	}
	errCh := make(chan error, 1)
	log.Printf("BB verifier listens on %s", *listen)
	go func() { errCh <- srv.ListenAndServe() }()
	select {
	case err := <-errCh:
		return fmt.Errorf("BB verifier: %w", err)
	case <-ctx.Done():
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return srv.Shutdown(shutdown)
	}
}
