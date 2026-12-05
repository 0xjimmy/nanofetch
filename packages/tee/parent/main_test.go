package main

import (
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
	if err := validateProofArtifacts(dir, meas); err == nil {
		t.Fatal("accepted empty proof directory")
	}
	for _, name := range []string{
		"nitro-proof", "prove-worker", "verify-proof", "profile.json",
		"observation.pkp", "observation.pkv", "leaf-feed.pkp", "leaf-feed.pkv", "chain.pkp", "chain.pkv",
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("x"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := validateProofArtifacts(dir, meas); err == nil {
		t.Fatal("accepted missing measurements file")
	}
	if err := os.WriteFile(meas, []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := validateProofArtifacts(dir, meas); err != nil {
		t.Fatalf("valid artifacts rejected: %v", err)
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
		{"unknown_evidence_kind", `{"feed":"hyperliquid-perp-btc-mark","evidenceKind":"unknown"}`, http.StatusNotImplemented},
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
