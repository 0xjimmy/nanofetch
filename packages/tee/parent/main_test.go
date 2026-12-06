package main

import (
	"crypto/sha256"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestValidateProofArtifacts(t *testing.T) {
	dir := t.TempDir()
	meas := filepath.Join(dir, "measurements.json")
	pin := fmt.Sprintf("%x", sha256.Sum256([]byte("x")))
	if err := validateProofArtifacts(dir, meas, pin, pin); err == nil {
		t.Fatal("accepted empty proof directory")
	}
	for _, name := range []string{
		"nitro-proof",
		"bb",
		"noir-execute",
		"nitro_observation.json",
		"nitro_observation.vk",
		"nitro_chain.json",
		"nitro_chain.vk",
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("x"), 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := validateProofArtifacts(dir, meas, pin, pin); err == nil {
		t.Fatal("accepted missing measurements file")
	}
	if err := os.WriteFile(meas, []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := validateProofArtifacts(dir, meas, pin, pin); err != nil {
		t.Fatalf("valid artifacts rejected: %v", err)
	}
	if err := validateProofArtifacts(dir, meas, strings.Repeat("0", 64), pin); err == nil {
		t.Fatal("accepted a verifier key that differs from its pin")
	}
}

func TestObserveRequiresAProofRelease(t *testing.T) {
	for _, body := range []string{`{}`, `{"evidenceKind":"zk"}`, `{"evidenceKind":"zk-nitro-v2"}`} {
		req := httptest.NewRequest(http.MethodPost, "/observe", strings.NewReader(body))
		rec := httptest.NewRecorder()
		(&parentServer{}).handleObserve(rec, req)
		if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), `"code":"proof_release_unavailable"`) {
			t.Fatalf("%s: status=%d body=%s", body, rec.Code, rec.Body.String())
		}
	}
}

func TestObserveZKRequestValidation(t *testing.T) {
	srv := &parentServer{
		proofDir: "/opt/nanofetch/proof",
		caDir:    t.TempDir(),
	}
	validChal := strings.Repeat("1", 64)
	zeroChal := strings.Repeat("0", 64)

	cases := []struct {
		name string
		body string
		want int
	}{
		{"missing_challenge", `{"feed":"hyperliquid-perp-btc-mark","evidenceKind":"zk"}`, http.StatusBadRequest},
		{"zero_challenge", `{"feed":"hyperliquid-perp-btc-mark","evidenceKind":"zk","challenge":"` + zeroChal + `"}`, http.StatusBadRequest},
		{"bad_known_state", `{"feed":"hyperliquid-perp-btc-mark","evidenceKind":"zk","challenge":"` + validChal + `","knownChainStates":["not-hex"]}`, http.StatusBadRequest},
		{"both_ca_date_and_pem", `{"feed":"hyperliquid-perp-btc-mark","evidenceKind":"zk-nitro-v2","challenge":"` + validChal + `","caDate":"2026-12-03","caPem":"pem"}`, http.StatusBadRequest},
		{"both_feed_and_policy", `{"feed":"a","policy":{},"challenge":"` + validChal + `"}`, http.StatusBadRequest},
		{"bad_feed_name", `{"feed":"../../binance-spot-btcusdt-last","challenge":"` + validChal + `"}`, http.StatusBadRequest},
		{"unknown_evidence_kind", `{"feed":"hyperliquid-perp-btc-mark","evidenceKind":"unknown"}`, http.StatusBadRequest},
		{"raw_evidence_kind", `{"feed":"hyperliquid-perp-btc-mark","evidenceKind":"raw-nitro-v2"}`, http.StatusBadRequest},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, "/observe", strings.NewReader(tc.body))
			rec := httptest.NewRecorder()
			srv.handleObserve(rec, req)
			if rec.Code != tc.want {
				t.Fatalf("status=%d, want %d (body=%s)", rec.Code, tc.want, rec.Body.String())
			}
		})
	}
}

func TestAcceptsNDJSON(t *testing.T) {
	for _, tc := range []struct {
		accept string
		want   bool
	}{
		{"", false},
		{"application/json", false},
		{"application/x-ndjson", true},
		{"application/x-ndjson, application/json", true},
		{"application/json, application/x-ndjson;q=0.9", true},
	} {
		req := httptest.NewRequest(http.MethodPost, "/observe", nil)
		if tc.accept != "" {
			req.Header.Set("Accept", tc.accept)
		}
		if got := acceptsNDJSON(req); got != tc.want {
			t.Fatalf("Accept=%q: got %v, want %v", tc.accept, got, tc.want)
		}
	}
}

func TestParentBearerAuth(t *testing.T) {
	srv := &parentServer{authToken: "secret-prover-token"}
	for _, path := range []string{"/health", "/observe"} {
		method := http.MethodGet
		if path == "/observe" {
			method = http.MethodPost
		}
		// Unauthenticated rejected
		req := httptest.NewRequest(method, path, strings.NewReader(`{}`))
		rec := httptest.NewRecorder()
		if path == "/health" {
			srv.handleHealth(rec, req)
		} else {
			srv.handleObserve(rec, req)
		}
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("%s without token: status=%d, want 401", path, rec.Code)
		}
		// Wrong token rejected
		reqBad := httptest.NewRequest(method, path, strings.NewReader(`{}`))
		reqBad.Header.Set("Authorization", "Bearer wrong")
		recBad := httptest.NewRecorder()
		if path == "/health" {
			srv.handleHealth(recBad, reqBad)
		} else {
			srv.handleObserve(recBad, reqBad)
		}
		if recBad.Code != http.StatusUnauthorized {
			t.Fatalf("%s with wrong token: status=%d, want 401", path, recBad.Code)
		}
	}
	// Correct token proceeds past auth check on /observe (returns 503 because proofDir is unset).
	reqOk := httptest.NewRequest(http.MethodPost, "/observe", strings.NewReader(`{}`))
	reqOk.Header.Set("Authorization", "Bearer secret-prover-token")
	recOk := httptest.NewRecorder()
	srv.handleObserve(recOk, reqOk)
	if recOk.Code != http.StatusServiceUnavailable {
		t.Fatalf("/observe with valid token: status=%d, want 503", recOk.Code)
	}
}
