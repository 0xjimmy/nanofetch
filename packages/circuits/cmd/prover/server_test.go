package main

import (
	"crypto/sha256"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/0xjimmy/nanofetch/packages/circuits/release"
	"github.com/0xjimmy/nanofetch/packages/circuits/statement"
)

func TestAdmission(t *testing.T) {
	m := new(release.Manifest)
	m.Activation.Until = statement.MaxTime
	s := &server{manifest: m, token: sha256.Sum256([]byte("Bearer test"))}
	for _, tc := range []struct {
		method, path, token, body string
		busy                      bool
		status                    int
	}{
		{"GET", "/health", "", "", false, 401},
		{"GET", "/health", "Bearer test", "", false, 200},
		{"POST", "/prove", "Bearer bad", "", false, 401},
		{"POST", "/prove", "Bearer test", "", true, 429},
		{"POST", "/prove", "Bearer test", strings.Repeat("x", maxRequest+1), false, 400},
		{"POST", "/prove", "Bearer test", `{"jobId":"a","jobId":"b"}`, false, 422},
		{"POST", "/prove", "Bearer test", `{}`, false, 422},
	} {
		req := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
		req.Header.Set("Authorization", tc.token)
		req.Header.Set("Content-Type", "application/json")
		s.busy.Store(tc.busy)
		res := httptest.NewRecorder()
		s.ServeHTTP(res, req)
		if res.Code != tc.status || s.busy.Load() != tc.busy {
			t.Fatalf("%s got %d want %d", tc.path, res.Code, tc.status)
		}
	}
}
