package main

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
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
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
)

const (
	maxParentFrameBytes = 2 * 1024 * 1024
	// Allow the policy, inline CA PEM, and JSON encoding overhead.
	maxHTTPBodyBytes = 2 * 1024 * 1024
)

type ObserveHTTPRequest struct {
	Feed               string          `json:"feed,omitempty"`
	Policy             json.RawMessage `json:"policy,omitempty"`
	ExpectedPolicyHash string          `json:"expectedPolicyHash,omitempty"`
	EvidenceKind       string          `json:"evidenceKind,omitempty"`
	CaDate             string          `json:"caDate,omitempty"`
	CaPem              string          `json:"caPem,omitempty"`
	ExpectedCaHash     string          `json:"expectedCaHash,omitempty"`
	Challenge          string          `json:"challenge,omitempty"`
	KnownChainStates   []string        `json:"knownChainStates,omitempty"`
}

type parentServer struct {
	enclaveCID       uint32
	enclavePort      uint32
	enclaveTCP       string
	policiesDir      string
	caDir            string
	activeJobs       atomic.Int32
	proofJob         atomic.Bool
	proofDir         string
	proofObsVkDigest string
	proofChainVk     string
	measurementsPath string
	proofMaxAge      uint64
	authToken        string
	heartbeatEvery   time.Duration
}

func main() {
	listenAddr := flag.String("listen", "0.0.0.0:8080", "HTTP listen address for job API")
	enclaveCID := flag.Uint("enclave-cid", 16, "vsock CID of running Nitro enclave")
	enclavePort := flag.Uint("enclave-port", 5000, "vsock port of enclave job server")
	proxyPort := flag.Uint("proxy-port", 5001, "vsock port for parent outbound TCP proxy")
	enclaveTCP := flag.String("enclave-tcp", "", "dev-only (!nitro) enclave TCP address")
	proxyTCP := flag.String("proxy-tcp", "", "dev-only (!nitro) proxy TCP listen address")
	devRemap := flag.String("dev-remap", "", "dev-only (!nitro) host:port=ip:port remap")
	policiesDir := flag.String("policies-dir", "../policies/feeds", "directory containing feed JSON files")
	caDir := flag.String("ca-dir", "../../.tmp/ca", "directory containing cacert-YYYY-MM-DD.pem files")
	proofDir := flag.String("proof-dir", os.Getenv("NANOFETCH_PROOF_DIR"), "installed UltraHonk proof artifacts")
	proofObsVk := flag.String("proof-obs-vk-sha256", os.Getenv("NANOFETCH_PROOF_OBS_VK_SHA256"), "trusted observation verifier key digest")
	proofChainVk := flag.String("proof-chain-vk-sha256", os.Getenv("NANOFETCH_PROOF_CHAIN_VK_SHA256"), "trusted chain verifier key digest")
	measurementsPath := flag.String("measurements", os.Getenv("NANOFETCH_MEASUREMENTS"), "trusted Nitro release measurements file")
	defaultAge := os.Getenv("NANOFETCH_PROOF_MAX_AGE_MS")
	if defaultAge == "" {
		defaultAge = "60000"
	}
	proofAgeArg := flag.String("proof-max-age-ms", defaultAge, "maximum observation age in milliseconds at proof delivery")
	authToken := flag.String("auth-token", os.Getenv("NANOFETCH_PROVER_TOKEN"), "optional bearer token required on HTTP API")
	showVersion := flag.Bool("version", false, "print version and exit")
	flag.Parse()

	if *showVersion {
		fmt.Printf("nanofetch-parent v%d\n", protocol.ProtocolVersion)
		return
	}

	var proofAge uint64
	if *proofDir != "" {
		var err error
		proofAge, err = strconv.ParseUint(*proofAgeArg, 10, 64)
		if !filepath.IsAbs(*proofDir) || err != nil || proofAge == 0 {
			log.Fatal("proof-dir must be absolute and proof-max-age-ms must be a positive integer")
		}
		if *measurementsPath == "" {
			*measurementsPath = "/opt/nanofetch/measurements.json"
		}
		if err := validateProofArtifacts(*proofDir, *measurementsPath, *proofObsVk, *proofChainVk); err != nil {
			log.Fatalf("invalid proof artifacts: %v", err)
		}
	}

	proxyLn, err := listenProxy(*proxyTCP, uint32(*proxyPort))
	if err != nil {
		log.Fatalf("failed binding outbound proxy listener: %v", err)
	}
	defer proxyLn.Close()

	remap := parseDevRemap(*devRemap)
	go func() {
		if err := ServeOutboundProxy(proxyLn, remap); err != nil {
			log.Fatalf("outbound proxy stopped: %v", err)
		}
	}()

	srv := &parentServer{
		enclaveCID:       uint32(*enclaveCID),
		enclavePort:      uint32(*enclavePort),
		enclaveTCP:       *enclaveTCP,
		policiesDir:      *policiesDir,
		caDir:            *caDir,
		proofDir:         *proofDir,
		proofObsVkDigest: *proofObsVk,
		proofChainVk:     *proofChainVk,
		measurementsPath: *measurementsPath,
		proofMaxAge:      proofAge,
		authToken:        strings.TrimSpace(*authToken),
		heartbeatEvery:   20 * time.Second,
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/health", srv.handleHealth)
	mux.HandleFunc("/observe", srv.handleObserve)

	httpSrv := &http.Server{
		Addr:              *listenAddr,
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      45 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	log.Printf("nanofetch-parent v%d listening on http://%s (proxy=%s, zk=%v)", protocol.ProtocolVersion, *listenAddr, proxyLn.Addr().String(), srv.proofDir != "")
	if err := httpSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatalf("HTTP server error: %v", err)
	}
}

func validateProofArtifacts(proofDir, measurementsPath, obsVKPin, chainVKPin string) error {
	for _, artifact := range []struct {
		name       string
		executable bool
	}{
		{"nitro-proof", true}, {"bb", true}, {"noir-execute", true},
		{"nitro_observation.json", false}, {"nitro_chain.json", false},
	} {
		info, err := os.Stat(filepath.Join(proofDir, artifact.name))
		if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
			return fmt.Errorf("missing or empty proof artifact %q", artifact.name)
		}
		if artifact.executable && info.Mode().Perm()&0100 == 0 {
			return fmt.Errorf("proof artifact %q is not executable by its owner", artifact.name)
		}
	}
	for _, vk := range []struct{ name, pin string }{
		{"nitro_observation.vk", obsVKPin}, {"nitro_chain.vk", chainVKPin},
	} {
		expected, err := protocol.ParseHex32(vk.pin, vk.name+" SHA-256")
		if err != nil {
			return err
		}
		key, err := protocol.ReadFileBounded(filepath.Join(proofDir, vk.name), 64<<10)
		if err != nil || len(key) == 0 || sha256.Sum256(key) != expected {
			return fmt.Errorf("proof artifact %q does not match its SHA-256 pin", vk.name)
		}
	}
	if info, err := os.Stat(measurementsPath); err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
		return fmt.Errorf("missing measurements file %q", measurementsPath)
	}
	return nil
}

func (s *parentServer) authorized(r *http.Request) bool {
	if s.authToken == "" {
		return true
	}
	want := "Bearer " + s.authToken
	return subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte(want)) == 1
}

func (s *parentServer) handleHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	if !s.authorized(r) {
		writeFailure(w, http.StatusUnauthorized, "auth", "unauthorized", "bearer authorization required", nil)
		return
	}
	conn, err := s.openEnclave()
	if err != nil {
		writeFailure(w, http.StatusServiceUnavailable, "enclave", "enclave_unreachable", "enclave is not ready", nil)
		return
	}
	conn.Close()
	evidenceKinds := []string{}
	if s.proofDir != "" {
		evidenceKinds = append(evidenceKinds, "zk-nitro-v2")
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":                     true,
		"version":                protocol.ProtocolVersion,
		"activeJobs":             s.activeJobs.Load(),
		"zkEnabled":              s.proofDir != "",
		"proofBusy":              s.proofJob.Load(),
		"supportedEvidenceKinds": evidenceKinds,
	})
}

func (s *parentServer) handleObserve(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	if !s.authorized(r) {
		writeFailure(w, http.StatusUnauthorized, "auth", "unauthorized", "bearer authorization required", nil)
		return
	}
	if s.activeJobs.Add(1) > protocol.MaxJobs {
		s.activeJobs.Add(-1)
		writeFailure(w, http.StatusTooManyRequests, "input", "rate_limited", "too many concurrent jobs", nil)
		return
	}
	defer s.activeJobs.Add(-1)

	rawBody, err := protocol.ReadBounded(r.Body, maxHTTPBodyBytes)
	if err != nil || len(rawBody) == 0 {
		writeFailure(w, http.StatusBadRequest, "input", "invalid_request", "request body missing or exceeds size limit", nil)
		return
	}

	var req ObserveHTTPRequest
	if _, err := protocol.DecodeObject(rawBody, &req); err != nil {
		writeFailure(w, http.StatusBadRequest, "input", "invalid_request", "malformed JSON request", nil)
		return
	}

	if req.EvidenceKind != "" && req.EvidenceKind != "zk" && req.EvidenceKind != "zk-nitro-v2" {
		writeFailure(w, http.StatusBadRequest, "proof", "unsupported_evidence", "observations require a ZK proof", nil)
		return
	}
	if s.proofDir == "" {
		writeFailure(w, http.StatusServiceUnavailable, "proof", "proof_release_unavailable", "the proof release is not installed", nil)
		return
	}
	challenge, err := protocol.ParseHex32(req.Challenge, "challenge")
	if err != nil || challenge == ([32]byte{}) {
		writeFailure(w, http.StatusBadRequest, "input", "invalid_challenge", "a proof requires a nonzero caller challenge", nil)
		return
	}
	if len(req.KnownChainStates) > 16 {
		writeFailure(w, http.StatusBadRequest, "input", "invalid_request", "too many knownChainStates entries", nil)
		return
	}
	for _, h := range req.KnownChainStates {
		if _, err := protocol.ParseHex32(h, "knownChainStates"); err != nil {
			writeFailure(w, http.StatusBadRequest, "input", "invalid_request", "invalid knownChainStates digest", nil)
			return
		}
	}
	if (req.Feed != "") == (len(req.Policy) != 0) {
		writeFailure(w, http.StatusBadRequest, "input", "invalid_request", "select one feed or inline policy", nil)
		return
	}
	if req.CaDate != "" && req.CaPem != "" {
		writeFailure(w, http.StatusBadRequest, "input", "invalid_request", "select caDate or inline caPem, not both", nil)
		return
	}

	var policyJSON []byte
	if len(req.Policy) > 0 {
		policyJSON = req.Policy
	} else {
		policyJSON, err = s.loadPolicyJSON(req.Feed)
		if err != nil {
			writeFailure(w, http.StatusBadRequest, "input", "policy_not_found", err.Error(), nil)
			return
		}
	}

	var caPEM []byte
	if req.CaPem != "" {
		caPEM = []byte(req.CaPem)
		if len(caPEM) > protocol.MaxCABundleBytes {
			writeFailure(w, http.StatusBadRequest, "input", "invalid_ca_bundle", "inline CA bundle exceeds size limit", nil)
			return
		}
	} else {
		caPEM, err = s.loadCaPEM(req.CaDate)
		if err != nil {
			writeFailure(w, http.StatusBadRequest, "input", "invalid_ca_bundle", err.Error(), nil)
			return
		}
	}

	fetchStarted := time.Now()
	reply, err := s.callEnclave(r.Context(), protocol.EnclaveJob{
		PolicyJSON:         policyJSON,
		ExpectedPolicyHash: req.ExpectedPolicyHash,
		CaPEM:              caPEM,
		ExpectedCaHash:     req.ExpectedCaHash,
		ChallengeHex:       req.Challenge,
	})
	if err != nil {
		if r.Context().Err() != nil {
			return
		}
		writeFailure(w, http.StatusBadGateway, "enclave", "enclave_unreachable", err.Error(), nil)
		return
	}
	if !reply.OK || reply.Success == nil {
		if reply.Failure != nil {
			writeFailure(w, statusForStage(reply.Failure.Stage), reply.Failure.Stage, reply.Failure.Code, reply.Failure.Message, reply.Failure.UpstreamStatus)
			return
		}
		writeFailure(w, http.StatusInternalServerError, "enclave", "observe_failed", "enclave returned empty reply", nil)
		return
	}
	fetchMs := time.Since(fetchStarted).Milliseconds()
	// Acquire the single-host prover lock only after enclave I/O finishes.
	if !s.proofJob.CompareAndSwap(false, true) {
		writeFailure(w, http.StatusTooManyRequests, "proof", "busy", "another proof is running", nil)
		return
	}
	defer s.proofJob.Store(false)
	rc := http.NewResponseController(w)
	if err := rc.SetWriteDeadline(time.Now().Add(6 * time.Minute)); err != nil {
		writeFailure(w, http.StatusInternalServerError, "proof", "deadline", "cannot set proof response deadline", nil)
		return
	}

	stream := acceptsNDJSON(r)
	var streamMu sync.Mutex
	emitNDJSON := func(payload any) {
		streamMu.Lock()
		defer streamMu.Unlock()
		writeNDJSON(w, rc, payload)
	}
	stopHeartbeat := func() {}
	if stream {
		w.Header().Set("Content-Type", "application/x-ndjson")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Accel-Buffering", "no")
		w.WriteHeader(http.StatusOK)
		emitNDJSON(map[string]any{
			"event":     "fetched",
			"enclaveMs": fetchMs,
		})
		interval := s.heartbeatEvery
		if interval <= 0 {
			interval = 20 * time.Second
		}
		hbDone := make(chan struct{})
		hbStopped := make(chan struct{})
		go func() {
			defer close(hbStopped)
			ticker := time.NewTicker(interval)
			defer ticker.Stop()
			for {
				select {
				case <-hbDone:
					return
				case <-r.Context().Done():
					return
				case <-ticker.C:
					emitNDJSON(map[string]any{"event": "heartbeat"})
				}
			}
		}()
		stopHeartbeat = func() {
			close(hbDone)
			<-hbStopped
		}
	}

	proofStarted := time.Now()
	result, err := s.prove(r.Context(), reply.Success, policyJSON, caPEM, req.Challenge, req.KnownChainStates)
	stopHeartbeat()
	if err != nil {
		if r.Context().Err() != nil {
			return
		}
		log.Printf("proof job failed: %v", err)
		status := http.StatusBadGateway
		code := "prove_failed"
		msg := "observation proof failed"
		if errors.Is(err, context.DeadlineExceeded) {
			status = http.StatusGatewayTimeout
			code = "prove_timeout"
			msg = "observation proof timed out"
		}
		if stream {
			emitNDJSON(map[string]any{
				"event":      "error",
				"httpStatus": status,
				"failure": protocol.ObserveFailure{
					Stage:   "proof",
					Code:    code,
					Message: msg,
				},
			})
			return
		}
		writeFailure(w, status, "proof", code, msg, nil)
		return
	}
	proofMs := time.Since(proofStarted).Milliseconds()
	if stream {
		emitNDJSON(map[string]any{
			"event":     "result",
			"enclaveMs": fetchMs,
			"proofMs":   proofMs,
			"envelope":  result,
		})
		return
	}
	w.Header().Set("Server-Timing", fmt.Sprintf("enclave;dur=%d, proof;dur=%d", fetchMs, proofMs))
	writeJSON(w, http.StatusOK, result)
}

func (s *parentServer) loadPolicyJSON(name string) ([]byte, error) {
	clean := strings.TrimSuffix(name, ".json")
	if clean == "" || clean == "." || clean == ".." || strings.ContainsAny(clean, `/\`) {
		return nil, fmt.Errorf("invalid feed name")
	}
	path := filepath.Join(s.policiesDir, clean+".json")
	raw, err := protocol.ReadFileBounded(path, protocol.MaxPolicyBytes)
	if err != nil {
		return nil, fmt.Errorf("feed policy %q not found", clean)
	}
	return raw, nil
}

func (s *parentServer) loadCaPEM(caDate string) ([]byte, error) {
	if caDate != "" {
		if _, err := time.Parse(time.DateOnly, caDate); err != nil {
			return nil, fmt.Errorf("invalid caDate")
		}
		return protocol.ReadFileBounded(filepath.Join(s.caDir, "cacert-"+caDate+".pem"), protocol.MaxCABundleBytes)
	}
	entries, err := os.ReadDir(s.caDir)
	if err != nil {
		return nil, fmt.Errorf("CA directory %q unreadable: %w", s.caDir, err)
	}
	// os.ReadDir returns entries sorted by name. Start with the latest date.
	for i := len(entries) - 1; i >= 0; i-- {
		e := entries[i]
		if !e.IsDir() && strings.HasPrefix(e.Name(), "cacert-") && strings.HasSuffix(e.Name(), ".pem") {
			return protocol.ReadFileBounded(filepath.Join(s.caDir, e.Name()), protocol.MaxCABundleBytes)
		}
	}
	return nil, fmt.Errorf("no cacert-*.pem found in %q", s.caDir)
}

func (s *parentServer) openEnclave() (net.Conn, error) {
	conn, err := dialEnclave(s.enclaveTCP, s.enclaveCID, s.enclavePort)
	if err != nil {
		return nil, err
	}
	_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
	var version [1]byte
	if _, err := io.ReadFull(conn, version[:]); err != nil || version[0] != byte(protocol.ProtocolVersion) {
		conn.Close()
		return nil, fmt.Errorf("enclave did not announce protocol v%d", protocol.ProtocolVersion)
	}
	return conn, nil
}

func (s *parentServer) callEnclave(ctx context.Context, job protocol.EnclaveJob) (*protocol.EnclaveReply, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	conn, err := s.openEnclave()
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()

	_ = conn.SetDeadline(time.Now().Add(35 * time.Second))

	if err := protocol.WriteJSONFrame(conn, job, maxParentFrameBytes); err != nil {
		return nil, err
	}
	var reply protocol.EnclaveReply
	if err := protocol.ReadJSONFrame(conn, &reply, maxParentFrameBytes); err != nil {
		return nil, err
	}
	return &reply, nil
}

func statusForStage(stage string) int {
	switch stage {
	case "input":
		return http.StatusBadRequest
	case "transform", "time":
		return http.StatusUnprocessableEntity
	case "network", "tls", "http":
		return http.StatusBadGateway
	default:
		return http.StatusInternalServerError
	}
}

func writeFailure(w http.ResponseWriter, httpStatus int, stage, code, msg string, upstreamStatus *int) {
	writeJSON(w, httpStatus, protocol.ObserveFailure{
		Stage:          stage,
		Code:           code,
		Message:        msg,
		UpstreamStatus: upstreamStatus,
	})
}

func acceptsNDJSON(r *http.Request) bool {
	for _, part := range strings.Split(r.Header.Get("Accept"), ",") {
		mediaType, _, _ := strings.Cut(part, ";")
		if strings.EqualFold(strings.TrimSpace(mediaType), "application/x-ndjson") {
			return true
		}
	}
	return false
}

func writeNDJSON(w http.ResponseWriter, rc *http.ResponseController, payload any) {
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(payload)
	_ = rc.Flush()
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(payload)
}
