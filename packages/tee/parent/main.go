package main

import (
	"encoding/json"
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
	"sync/atomic"
	"time"

	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
)

const (
	maxParentFrameBytes = 2 * 1024 * 1024
	maxHTTPBodyBytes    = 128 * 1024
)

type ObserveHTTPRequest struct {
	Feed               string          `json:"feed,omitempty"`
	Policy             json.RawMessage `json:"policy,omitempty"`
	ExpectedPolicyHash string          `json:"expectedPolicyHash,omitempty"`
	EvidenceKind       string          `json:"evidenceKind,omitempty"`
	CaDate             string          `json:"caDate,omitempty"`
	ExpectedCaHash     string          `json:"expectedCaHash,omitempty"`
	Challenge          string          `json:"challenge,omitempty"`
}

type parentServer struct {
	enclaveCID     uint32
	enclavePort    uint32
	enclaveTCP     string
	policiesDir    string
	caDir          string
	activeJobs     atomic.Int32
	proofJob       atomic.Bool
	proofDir       string
	proofKeyDigest string
	proofMaxAge    uint64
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
	proofDir := flag.String("proof-dir", os.Getenv("NANOFETCH_PROOF_DIR"), "installed native observation proof artifacts")
	proofPin := flag.String("proof-vk-sha256", os.Getenv("NANOFETCH_PROOF_VK_SHA256"), "trusted observation verifier key digest")
	defaultAge := uint64(60000)
	if value := os.Getenv("NANOFETCH_PROOF_MAX_AGE_MS"); value != "" {
		var err error
		defaultAge, err = strconv.ParseUint(value, 10, 64)
		if err != nil || defaultAge == 0 {
			log.Fatal("invalid proof freshness window")
		}
	}
	proofAge := flag.Uint64("proof-max-age-ms", defaultAge, "maximum observation age at proof delivery")
	showVersion := flag.Bool("version", false, "print version and exit")
	flag.Parse()

	if *showVersion {
		fmt.Printf("nanofetch-parent v%d\n", protocol.ProtocolVersion)
		return
	}

	if *proofDir != "" {
		if !filepath.IsAbs(*proofDir) || *proofAge == 0 {
			log.Fatal("proof-dir must be absolute and proof-max-age-ms must be positive")
		}
		if _, err := protocol.ParseHex32(*proofPin, "proof-vk-sha256"); err != nil {
			log.Fatal(err)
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
		enclaveCID:  uint32(*enclaveCID),
		enclavePort: uint32(*enclavePort),
		enclaveTCP:  *enclaveTCP,
		policiesDir: *policiesDir,
		caDir:       *caDir,
		proofDir:    *proofDir, proofKeyDigest: *proofPin, proofMaxAge: *proofAge,
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/health", srv.handleHealth)
	mux.HandleFunc("/observe", srv.handleObserve)

	httpSrv := &http.Server{
		Addr:              *listenAddr,
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      45 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	log.Printf("nanofetch-parent v%d listening on http://%s (proxy=%s)", protocol.ProtocolVersion, *listenAddr, proxyLn.Addr().String())
	if err := httpSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatalf("HTTP server error: %v", err)
	}
}

func (s *parentServer) handleHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	conn, err := s.openEnclave()
	if err != nil {
		writeFailure(w, http.StatusServiceUnavailable, "enclave", "enclave_unreachable", "enclave is not ready", nil)
		return
	}
	conn.Close()
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":         true,
		"version":    protocol.ProtocolVersion,
		"activeJobs": s.activeJobs.Load(),
	})
}

func (s *parentServer) handleObserve(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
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
		writeFailure(w, http.StatusBadRequest, "input", "invalid_request", "request body missing or exceeds 128 KiB", nil)
		return
	}

	var req ObserveHTTPRequest
	if _, err := protocol.DecodeObject(rawBody, &req); err != nil {
		writeFailure(w, http.StatusBadRequest, "input", "invalid_request", "malformed JSON request", nil)
		return
	}

	zk := req.EvidenceKind == "zk" && s.proofDir != ""
	if !zk && req.EvidenceKind != "" && req.EvidenceKind != protocol.EvidenceKind {
		writeFailure(w, http.StatusNotImplemented, "proof", "unsupported_evidence", "requested evidence format is unavailable", nil)
		return
	}
	if zk {
		challenge, err := protocol.ParseHex32(req.Challenge, "challenge")
		if err != nil || challenge == ([32]byte{}) {
			writeFailure(w, http.StatusBadRequest, "input", "invalid_challenge", "a proof requires a nonzero caller challenge", nil)
			return
		}
		if !s.proofJob.CompareAndSwap(false, true) {
			writeFailure(w, http.StatusTooManyRequests, "proof", "busy", "another proof is running", nil)
			return
		}
		defer s.proofJob.Store(false)
		if err := http.NewResponseController(w).SetWriteDeadline(time.Now().Add(6 * time.Minute)); err != nil {
			writeFailure(w, http.StatusInternalServerError, "proof", "deadline", "cannot set proof response deadline", nil)
			return
		}
	}
	if (req.Feed != "") == (len(req.Policy) != 0) {
		writeFailure(w, http.StatusBadRequest, "input", "invalid_request", "select one feed or inline policy", nil)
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

	caPEM, err := s.loadCaPEM(req.CaDate)
	if err != nil {
		writeFailure(w, http.StatusBadRequest, "input", "invalid_ca_bundle", err.Error(), nil)
		return
	}

	reply, err := s.callEnclave(protocol.EnclaveJob{
		PolicyJSON:         policyJSON,
		ExpectedPolicyHash: req.ExpectedPolicyHash,
		CaPEM:              caPEM,
		ExpectedCaHash:     req.ExpectedCaHash,
		ChallengeHex:       req.Challenge,
	})
	if err != nil {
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
	if zk {
		result, err := s.prove(r.Context(), reply.Success, policyJSON, caPEM, req.Challenge)
		if err != nil {
			log.Printf("proof job failed: %v", err)
			writeFailure(w, http.StatusBadGateway, "proof", "prove_failed", "observation proof failed", nil)
			return
		}
		writeJSON(w, http.StatusOK, result)
		return
	}
	writeJSON(w, http.StatusOK, reply.Success)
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

func (s *parentServer) callEnclave(job protocol.EnclaveJob) (*protocol.EnclaveReply, error) {
	conn, err := s.openEnclave()
	if err != nil {
		return nil, err
	}
	defer conn.Close()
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

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(payload)
}
