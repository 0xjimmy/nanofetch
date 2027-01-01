package main

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"strings"
	"sync/atomic"
	"time"

	"github.com/0xjimmy/nanofetch/packages/circuits/nitro"
	"github.com/0xjimmy/nanofetch/packages/circuits/proof"
	"github.com/0xjimmy/nanofetch/packages/circuits/relation"
	"github.com/0xjimmy/nanofetch/packages/circuits/release"
	"github.com/0xjimmy/nanofetch/packages/circuits/statement"
	"github.com/0xjimmy/nanofetch/packages/circuits/witness"
	strict "github.com/go-json-experiment/json"
)

type job struct {
	PublicKeys map[string]string `json:"publicKeys,omitempty"`
	ID         string            `json:"jobId"`
	Generation uint64            `json:"sessionGeneration"`
	Manifest   string            `json:"manifestDigest"`
	Evidence   string            `json:"evidenceDigest"`
	Tag        string            `json:"releaseTag"`
	CA         string            `json:"caHash"`
	Key        string            `json:"keyHash"`
	Public     string            `json:"publicKey"`
	TTL        uint32            `json:"ttlSeconds"`
	Document   string            `json:"attestationDocument"`
}

type server struct {
	manifest *release.Manifest
	digest   string
	token    [32]byte
	prover   *proof.Prover
	busy     atomic.Bool
}

const maxRequest = 32 << 10

func (s *server) prepare(data []byte) (string, *relation.Circuit, *statement.Session, error) {
	var j job
	var id [32]byte
	var in witness.BootInput
	c := s.manifest.Collector
	invalid := errors.New("invalid registration request")
	if strict.Unmarshal(data, &j, strict.RejectUnknownMembers(true)) != nil ||
		statement.Decode(id[:], "0x"+j.ID) != nil || j.Generation == 0 || j.Generation > statement.MaxTime ||
		j.Manifest != s.digest || j.Tag != c.ReleaseTag || j.CA != c.CaHash || s.manifest.Revoked(j.Key) {
		return "", nil, nil, invalid
	}
	in.DeploymentID = s.manifest.DeploymentID
	in.TTLSeconds = j.TTL
	in.MaxSessionTTLSeconds = c.MaxTTL
	if !s.manifest.AcceptsKeys(j.PublicKeys) {
		return "", nil, nil, invalid
	}
	in.PublicKeys = j.PublicKeys
	if j.Public == "" {
		j.Public = j.PublicKeys[statement.BLS]
	}
	if j.Public != "" {
		in.PublicKey = make([]byte, 256)
		if statement.Decode(in.PublicKey, j.Public) != nil {
			return "", nil, nil, invalid
		}
	}
	if statement.Decode(in.ReleaseTag[:], j.Tag) != nil || statement.Decode(in.CaHash[:], j.CA) != nil ||
		len(j.Document) > base64.StdEncoding.EncodedLen(nitro.MaxDocument) ||
		strings.ContainsAny(j.Document, "\r\n") {
		return "", nil, nil, invalid
	}
	raw, err := base64.StdEncoding.Strict().DecodeString(j.Document)
	defer clear(raw)
	sum := sha256.Sum256(raw)
	if err != nil || j.Evidence != statement.Hex(sum[:]) {
		return "", nil, nil, invalid
	}
	in.AttestationDoc = raw
	w, session, err := witness.Build(in)
	if err != nil {
		return "", nil, nil, err
	}
	if statement.Hex(session.KeyHash[:]) != j.Key || !s.manifest.Active(session.IssuedAtMs) {
		*w = relation.Circuit{}
		return "", nil, nil, invalid
	}
	return j.ID, w, session, nil
}

func (s *server) live(session *statement.Session) bool {
	now := uint64(time.Now().UnixMilli())
	return s.manifest.Active(now) && session.IssuedAtMs <= now && now < session.ExpiresAtMs
}

func (s *server) run(ctx context.Context, data []byte) (map[string]any, error) {
	start := time.Now()
	id, w, session, err := s.prepare(data)
	if err != nil {
		return nil, err
	}
	defer func() { *w = relation.Circuit{} }()
	if !s.live(session) || ctx.Err() != nil {
		return nil, errors.New("inactive job")
	}
	ready := time.Now()
	session.RegistrationProof, err = s.prover.Prove(w)
	if err != nil {
		return nil, err
	}
	if !s.live(session) || ctx.Err() != nil {
		return nil, errors.New("job expired")
	}
	return map[string]any{"ok": true, "jobId": id, "manifestDigest": s.digest, "session": session,
		"metrics": map[string]int64{"witnessMs": ready.Sub(start).Milliseconds(), "proveAndVerifyMs": time.Since(ready).Milliseconds()}}, nil
}

func (s *server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	auth := sha256.Sum256([]byte(r.Header.Get("Authorization")))
	if len(r.Header.Values("Authorization")) != 1 || subtle.ConstantTimeCompare(auth[:], s.token[:]) != 1 {
		http.Error(w, "unauthorized", 401)
		return
	}
	if r.URL.RawQuery != "" || r.URL.RawPath != "" {
		http.NotFound(w, r)
		return
	}
	if r.Method == "GET" && r.URL.Path == "/health" {
		busy := s.busy.Load()
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]any{"ok": true, "ready": !busy && s.manifest.Active(uint64(time.Now().UnixMilli())), "manifestDigest": s.digest, "keyLoaded": true, "busy": busy})
		return
	}
	if r.Method != "POST" || r.URL.Path != "/prove" {
		http.NotFound(w, r)
		return
	}
	if typ, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type")); typ != "application/json" {
		http.Error(w, "expected JSON", 415)
		return
	}
	if !s.busy.CompareAndSwap(false, true) {
		http.Error(w, "busy", 429)
		return
	}
	defer s.busy.Store(false)
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxRequest))
	defer clear(raw)
	if err != nil {
		http.Error(w, "invalid body", 400)
		return
	}
	result, err := s.run(r.Context(), raw)
	if err != nil {
		http.Error(w, "registration failed", 422)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(result)
}
