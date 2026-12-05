package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"golang.org/x/net/http/httpguts"
	"io"
	"net"
	"strconv"
	"strings"
	"time"

	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
)

type RelayConfig struct {
	TCPAddr   string
	ParentCID uint32
	ProxyPort uint32
}

// ExecuteVerifiedFetch is the only job that produces observation evidence.
func ExecuteVerifiedFetch(nsm NSMProvider, relay RelayConfig, job protocol.EnclaveJob) (*protocol.ObserveSuccess, error) {
	policy, policyHash, err := protocol.LoadAndHashPolicy(job.PolicyJSON)
	if err != nil {
		return nil, err
	}
	req, err := protocol.ResolveRequest(policy)
	if err != nil {
		return nil, err
	}
	pool, caHash, _, err := protocol.ParsePinnedCertPool(job.CaPEM)
	if err != nil {
		return nil, err
	}
	if job.ExpectedPolicyHash != "" && job.ExpectedPolicyHash != fmt.Sprintf("%x", policyHash) {
		return nil, protocol.NewStageError("input", "policy_hash_mismatch", "unexpected policy digest")
	}
	if job.ExpectedCaHash != "" && job.ExpectedCaHash != fmt.Sprintf("%x", caHash) {
		return nil, protocol.NewStageError("input", "ca_hash_mismatch", "unexpected HTTPS CA digest")
	}
	h := protocol.PayloadHeader{Version: protocol.ProtocolVersion, FeedID: protocol.ComputeFeedID(policy.Name),
		PolicyHash: policyHash, RequestHash: req.RequestHash, CaBundleHash: caHash}
	if job.ChallengeHex != "" {
		h.Challenge, err = protocol.ParseHex32(job.ChallengeHex, "challenge")
		if err != nil || h.Challenge == ([32]byte{}) {
			return nil, protocol.NewStageError("input", "invalid_challenge", "expected a nonzero 32-byte challenge")
		}
	}

	// Use the NSM clock to validate HTTPS certificates before sending the request.
	_, h.StartedAtMs, err = attest(nsm, nil)
	if err != nil {
		return nil, err
	}
	timeout := time.Duration(policy.EffectiveTimeoutMs()) * time.Millisecond
	rawBody, err := performTLS13HTTPFetch(relay, req, policy, pool, h.StartedAtMs, timeout)
	if err != nil {
		return nil, err
	}
	root, err := protocol.ParseStrictJSON(rawBody, protocol.DefaultJSONLimits)
	if err != nil {
		return nil, err
	}
	result, hasSource, sourceTime, err := protocol.ExecuteExtraction(policy, root)
	if err != nil {
		return nil, err
	}
	if hasSource {
		h.HasSourceTime, h.SourceTimestampMs = 1, sourceTime
	}
	content, err := protocol.EncodeCanonicalPayload(h, result)
	if err != nil {
		return nil, err
	}

	// Nitro supplies observedAtMs when it signs. Including it in the input
	// digest would require knowing the timestamp before the NSM call.
	digest := protocol.ObservationDigest(content)
	doc, observedAtMs, err := attest(nsm, digest[:])
	if err != nil {
		return nil, err
	}
	if err := protocol.CheckObservationTime(policy, &h, observedAtMs); err != nil {
		return nil, err
	}
	return &protocol.ObserveSuccess{EvidenceKind: protocol.EvidenceKind, CanonicalPayload: content, AttestationDoc: doc}, nil
}

func performTLS13HTTPFetch(
	relay RelayConfig,
	req *protocol.ResolvedRequest,
	policy *protocol.FeedPolicy,
	rootPool *x509.CertPool,
	t1Ms uint64,
	timeout time.Duration,
) ([]byte, error) {
	conn, err := dialParentProxy(relay.TCPAddr, relay.ParentCID, relay.ProxyPort)
	if err != nil {
		return nil, classifyNetErr("connect_failed", "failed connecting to parent relay", err)
	}
	defer conn.Close()

	deadline := time.Now().Add(timeout)
	_ = conn.SetDeadline(deadline)

	if err := protocol.WriteJSONFrame(conn, protocol.ProxyConnectRequest{
		Host: req.Host,
		Port: req.Port,
	}, 1024); err != nil {
		return nil, classifyNetErr("relay_closed", "failed sending target to parent relay", err)
	}

	tlsCfg := &tls.Config{
		ServerName:             req.Host,
		RootCAs:                rootPool,
		MinVersion:             tls.VersionTLS13,
		MaxVersion:             tls.VersionTLS13,
		ClientSessionCache:     nil,
		SessionTicketsDisabled: true,
		Time:                   func() time.Time { return time.UnixMilli(int64(t1Ms)) },
	}
	if policy.Request.TLSGroup != nil {
		tlsCfg.CurvePreferences = []tls.CurveID{tls.X25519MLKEM768}
	}
	tlsConn := tls.Client(conn, tlsCfg)
	defer tlsConn.Close()

	ctx, cancel := context.WithDeadline(context.Background(), deadline)
	defer cancel()
	if err := tlsConn.HandshakeContext(ctx); err != nil {
		return nil, classifyTLSErr(err)
	}

	if policy.Request.TLSGroup != nil && tlsConn.ConnectionState().CurveID != tls.X25519MLKEM768 {
		return nil, protocol.NewStageError("tls", "wrong_group", "required key exchange was not negotiated")
	}
	if _, err := tlsConn.Write(req.Wire); err != nil {
		return nil, classifyReadErr(err)
	}

	return readStrictHTTP200(tlsConn, policy.EffectiveMaxHeaderBytes(), policy.EffectiveMaxBodyBytes())
}

func readStrictHTTP200(r io.Reader, maxHeaderBytes, maxBodyBytes int) ([]byte, error) {
	br := bufio.NewReaderSize(r, maxHeaderBytes)
	remaining := maxHeaderBytes
	framing := func(msg string) error { return protocol.NewStageError("http", "invalid_framing", msg) }
	// Count all framing bytes, including chunk lengths and trailers.
	line := func() (string, error) {
		raw, err := br.ReadSlice('\n')
		remaining -= len(raw)
		if remaining < 0 || errors.Is(err, bufio.ErrBufferFull) {
			return "", framing("framing exceeds policy limit")
		}
		if err != nil {
			return "", classifyReadErr(err)
		}
		if !bytes.HasSuffix(raw, []byte("\r\n")) {
			return "", framing("expected CRLF")
		}
		return string(raw[:len(raw)-2]), nil
	}
	header := func(raw string) (string, string, error) {
		name, value, ok := strings.Cut(raw, ":")
		if !ok || !httpguts.ValidHeaderFieldName(name) || !httpguts.ValidHeaderFieldValue(value) {
			return "", "", framing("invalid header")
		}
		return strings.ToLower(name), strings.Trim(value, " \t"), nil
	}

	status, err := line()
	if err != nil {
		return nil, err
	}
	parts := strings.SplitN(status, " ", 3)
	if len(parts) != 3 || parts[0] != "HTTP/1.1" || len(parts[1]) != 3 || !httpguts.ValidHeaderFieldValue(parts[2]) {
		return nil, framing("invalid HTTP/1.1 status line")
	}
	code, err := strconv.ParseUint(parts[1], 10, 16)
	if err != nil || code < 100 || code > 599 {
		return nil, framing("invalid status code")
	}
	if code != 200 {
		return nil, &protocol.StageError{Stage: "http", Code: "upstream_status", Message: "upstream returned a non-200 status", UpstreamStatus: int(code)}
	}

	length := -1
	chunked := false
	for {
		raw, err := line()
		if err != nil {
			return nil, err
		}
		if raw == "" {
			break
		}
		name, value, err := header(raw)
		if err != nil {
			return nil, err
		}
		switch name {
		case "content-encoding":
			if !strings.EqualFold(value, "identity") {
				return nil, framing("unsupported content encoding")
			}
		case "content-length":
			n, err := strconv.ParseUint(value, 10, 63)
			if err != nil || length >= 0 || chunked {
				return nil, framing("invalid or repeated content length")
			}
			if n > uint64(maxBodyBytes) {
				return nil, protocol.NewStageError("http", "body_limit", "content length exceeds policy limit")
			}
			length = int(n)
		case "transfer-encoding":
			if chunked || length >= 0 || !strings.EqualFold(value, "chunked") {
				return nil, framing("invalid or repeated transfer encoding")
			}
			chunked = true
		}
	}
	var body bytes.Buffer
	if length >= 0 {
		if _, err := io.CopyN(&body, br, int64(length)); err != nil {
			return nil, classifyReadErr(err)
		}
	} else if chunked {
		for count := 0; ; count++ {
			raw, err := line()
			if err != nil {
				return nil, err
			}
			n, err := strconv.ParseUint(raw, 16, 32)
			if err != nil || len(raw) > 8 || count > protocol.DefaultMaxChunks {
				return nil, framing("invalid chunk length or count")
			}
			if n == 0 {
				break
			}
			if n > uint64(maxBodyBytes-body.Len()) {
				return nil, protocol.NewStageError("http", "body_limit", "chunks exceed policy limit")
			}
			if _, err := io.CopyN(&body, br, int64(n)); err != nil {
				return nil, classifyReadErr(err)
			}
			end, err := line()
			if err != nil || end != "" {
				return nil, framing("expected CRLF after chunk")
			}
		}
		for {
			raw, err := line()
			if err != nil {
				return nil, err
			}
			if raw == "" {
				break
			}
			name, _, err := header(raw)
			if err != nil || !httpguts.ValidTrailerHeader(name) || name == "content-encoding" {
				return nil, framing("invalid trailer")
			}
		}
	} else {
		return nil, framing("expected content length or chunked encoding")
	}
	if br.Buffered() != 0 {
		return nil, framing("trailing data after framed body")
	}
	return body.Bytes(), nil
}

func isTimeoutErr(err error) bool {
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var ne net.Error
	return errors.As(err, &ne) && ne.Timeout()
}

func classifyNetErr(defaultCode, msg string, err error) error {
	if isTimeoutErr(err) {
		return protocol.WrapStageError("network", "connect_timeout", msg, err)
	}
	return protocol.WrapStageError("network", defaultCode, msg, err)
}

func classifyReadErr(err error) error {
	if isTimeoutErr(err) {
		return protocol.WrapStageError("http", "read_timeout", "HTTP read timed out", err)
	}
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return protocol.WrapStageError("network", "relay_closed", "connection closed before HTTP response", err)
	}
	return protocol.WrapStageError("http", "invalid_framing", "HTTP transport read error", err)
}

func classifyTLSErr(err error) error {
	var hostErr x509.HostnameError
	if errors.As(err, &hostErr) {
		return protocol.WrapStageError("tls", "hostname_mismatch", "TLS certificate hostname mismatch", err)
	}
	var invErr x509.CertificateInvalidError
	if errors.As(err, &invErr) && invErr.Reason == x509.Expired {
		return protocol.WrapStageError("tls", "certificate_expired", "TLS certificate expired or not yet valid at NSM timestamp", err)
	}
	var unkErr x509.UnknownAuthorityError
	if errors.As(err, &unkErr) {
		return protocol.WrapStageError("tls", "untrusted_chain", "TLS certificate chain not trusted by pinned CA bundle", err)
	}
	if isTimeoutErr(err) {
		return protocol.WrapStageError("network", "connect_timeout", "TLS handshake timed out", err)
	}
	// If relay closed immediately because parent blocked or failed TCP connect before ServerHello:
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return protocol.WrapStageError("network", "connect_failed", "relay closed before TLS handshake", err)
	}
	return protocol.WrapStageError("tls", "handshake_failed", "TLS 1.3 handshake failed", err)
}
