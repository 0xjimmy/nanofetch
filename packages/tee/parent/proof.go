package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
	"github.com/0xjimmy/nanofetch/packages/tee/verifier"
	"net"
	"net/http"
	"time"
)

func socketClient(path string) *http.Client {
	return &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, "unix", path)
	}}}
}
func (s *parentServer) prove(ctx context.Context, raw *protocol.ObserveSuccess, policy, ca []byte, challenge string) (json.RawMessage, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	b, err := json.Marshal(raw)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, "POST", "http://worker/prove", bytes.NewReader(b))
	if err != nil {
		return nil, err
	}
	res, err := s.worker.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("worker returned status %d", res.StatusCode)
	}
	out, err := protocol.ReadBounded(res.Body, 16<<10)
	if err != nil {
		return nil, err
	}
	if !json.Valid(out) {
		return nil, fmt.Errorf("invalid proof response")
	}
	expected, err := protocol.ParseHex32(challenge, "challenge")
	if err != nil {
		return nil, err
	}
	root, _, err := protocol.ParseAWSNitroRoot()
	if err != nil {
		return nil, err
	}
	_, err = verifier.VerifyObservation(verifier.VerifyOptions{Response: *raw, RawPolicyJSON: policy, ExpectedCaHash: protocol.ComputeCaBundleHash(ca), ExpectedPCRs: s.measurements, NitroRootCert: root, Challenge: expected, NowMs: uint64(time.Now().UnixMilli()), MaxAgeMs: s.proofMaxAge, MaxSkewMs: 5000})
	if err != nil {
		return nil, err
	}
	return out, nil
}
