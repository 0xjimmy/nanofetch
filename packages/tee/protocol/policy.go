package protocol

import (
	"bytes"
	"encoding/hex"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"unicode"

	"golang.org/x/net/http/httpguts"
)

// The policy file format stays at v1. The evidence wire format has its own version.
func LoadAndHashPolicy(raw []byte) (*FeedPolicy, [32]byte, error) {
	var policy FeedPolicy
	var zero [32]byte
	if len(raw) > MaxPolicyBytes {
		return nil, zero, NewStageError("input", "invalid_policy", "policy exceeds size limit")
	}
	object, err := DecodeObject(raw, &policy)
	if err != nil {
		return nil, zero, WrapStageError("input", "invalid_policy", "invalid fixed policy", err)
	}
	canonical, err := CanonicalJSON(object)
	if err != nil {
		return nil, zero, WrapStageError("input", "invalid_policy", "invalid policy number or string", err)
	}
	id := ComputeFeedID(policy.Name)
	if policy.Version != 1 || !feedNameRE.MatchString(policy.Name) || policy.FeedID != hex.EncodeToString(id[:]) {
		return nil, zero, NewStageError("input", "invalid_policy", "invalid policy version, name, or feed ID")
	}
	if err := validateFields(policy.Output, true); err != nil {
		return nil, zero, err
	}
	for _, expr := range policy.Extract {
		if _, err := lexExpr(expr); err != nil {
			return nil, zero, err
		}
	}
	t := policy.Time
	if t.Mode != "event" && t.Mode != "fetch" {
		return nil, zero, NewStageError("input", "invalid_policy", "invalid time mode")
	}
	timeObject := object["time"].(map[string]any)
	if _, set := timeObject["sourceTimestampUnit"]; set && t.SourceTimestampUnit != "s" && t.SourceTimestampUnit != "ms" {
		return nil, zero, NewStageError("input", "invalid_policy", "invalid source timestamp unit")
	}
	if _, set := timeObject["sourceTimestampExpr"]; set || t.Mode == "event" {
		if _, err := lexExpr(t.SourceTimestampExpr); err != nil {
			return nil, zero, err
		}
	}
	if t.MaxRequestDurationMs != nil && *t.MaxRequestDurationMs == 0 {
		return nil, zero, NewStageError("input", "invalid_policy", "request duration must be positive")
	}
	if lim := policy.Limits; lim != nil {
		for _, n := range []*int{lim.MaxBodyBytes, lim.MaxHeaderBytes, lim.TimeoutMs} {
			if n != nil && *n <= 0 {
				return nil, zero, NewStageError("input", "invalid_policy", "limits must be positive")
			}
		}
	}
	return &policy, SHA256Chunks([]byte("nanofetch:policy:v1"), canonical), nil
}

func validateFields(fields []OutputField, requireNames bool) error {
	if len(fields) == 0 {
		return NewStageError("input", "invalid_policy", "empty output schema")
	}
	names := make(map[string]bool, len(fields))
	for _, f := range fields {
		if requireNames || f.Name != "" {
			if !fieldNameRE.MatchString(f.Name) || names[f.Name] {
				return NewStageError("input", "invalid_policy", "invalid or repeated output name")
			}
			names[f.Name] = true
		}
		if f.Scale != nil && (*f.Scale < 0 || *f.Scale > 38) || f.MaxLen != nil && *f.MaxLen < 1 {
			return NewStageError("input", "invalid_policy", "invalid output scale or length")
		}
		if f.Type != "struct" || f.Expr != "" {
			if _, err := lexExpr(f.Expr); err != nil {
				return err
			}
		}
		switch f.Type {
		case "struct":
			if len(f.Fields) == 0 {
				return NewStageError("input", "invalid_policy", "struct requires fields")
			}
		case "list":
			if f.Items == nil {
				return NewStageError("input", "invalid_policy", "list requires items")
			}
		case "u8", "u16", "u32", "u64", "u128", "i8", "i16", "i32", "i64", "i128", "address", "bool", "utf8", "bytes":
		default:
			if !fixedBytesRE.MatchString(f.Type) {
				return NewStageError("input", "invalid_policy", "unsupported output type")
			}
		}
		if f.Fields != nil {
			if err := validateFields(f.Fields, true); err != nil {
				return err
			}
		}
		if f.Items != nil {
			if err := validateFields([]OutputField{*f.Items}, false); err != nil {
				return err
			}
		}
	}
	return nil
}

// Build the wire request once. Its digest covers the same bytes that TLS sends,
// including Host, framing, fixed headers, and the canonical JSON body.
func ResolveRequest(policy *FeedPolicy) (*ResolvedRequest, error) {
	spec := policy.Request
	if spec.Method != "GET" && spec.Method != "POST" {
		return nil, NewStageError("input", "invalid_policy", "unsupported HTTP method")
	}
	if spec.TLSGroup != nil && *spec.TLSGroup != "X25519MLKEM768" {
		return nil, NewStageError("input", "invalid_policy", "unsupported required TLS group")
	}
	u, err := url.Parse(spec.URL)
	if err != nil || !strings.HasPrefix(spec.URL, "https://") || u.Hostname() == "" || u.User != nil ||
		strings.ContainsAny(spec.URL, "#{}\\") || strings.IndexFunc(spec.URL, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }) >= 0 {
		return nil, NewStageError("input", "invalid_policy", "expected a fixed HTTPS URL")
	}
	host, err := httpguts.PunycodeHostPort(strings.ToLower(u.Hostname()))
	if err != nil || strings.Contains(host, "%") {
		return nil, NewStageError("input", "invalid_policy", "invalid HTTPS hostname")
	}
	port := uint64(443)
	if s := u.Port(); s != "" {
		port, err = strconv.ParseUint(s, 10, 16)
		if err != nil || port == 0 {
			return nil, NewStageError("input", "invalid_policy", "invalid HTTPS port")
		}
	}
	switch {
	case port != 443:
		u.Host = net.JoinHostPort(host, strconv.FormatUint(port, 10))
	case strings.Contains(host, ":"):
		u.Host = "[" + host + "]"
	default:
		u.Host = host
	}

	var body []byte
	if spec.Body != nil {
		v, err := ParseStrictJSON(spec.Body, DefaultJSONLimits)
		if err != nil {
			return nil, err
		}
		body, err = CanonicalJSON(v)
		if err != nil || placeholderRE.Match(body) {
			return nil, NewStageError("input", "invalid_policy", "invalid fixed JSON body")
		}
	}
	req, err := http.NewRequest(spec.Method, u.String(), bytes.NewReader(body))
	if err != nil {
		return nil, WrapStageError("input", "invalid_policy", "invalid HTTP request", err)
	}
	req.Close = true
	req.Header.Set("Accept-Encoding", "identity")
	req.Header.Set("User-Agent", "NanoFetch/2")
	seen := make(map[string]bool, len(spec.Headers))
	for name, value := range spec.Headers {
		lower := strings.ToLower(name)
		switch lower {
		case "host", "content-length", "transfer-encoding", "connection", "accept-encoding", "user-agent", "trailer", "upgrade", "expect":
			return nil, NewStageError("input", "invalid_policy", "header reserved by transport")
		}
		if !httpguts.ValidHeaderFieldName(name) || seen[lower] {
			return nil, NewStageError("input", "invalid_policy", "invalid or duplicate HTTP header name")
		}
		seen[lower] = true
		values, ok := value.([]any)
		if !ok {
			values = []any{value}
		}
		for _, v := range values {
			s, ok := v.(string)
			if !ok || strings.IndexFunc(s, func(r rune) bool { return r < 0x20 || r == 0x7f }) >= 0 || placeholderRE.MatchString(s) {
				return nil, NewStageError("input", "invalid_policy", "invalid fixed HTTP header value")
			}
			req.Header.Add(name, s)
		}
	}
	var wire bytes.Buffer
	if err := req.Write(&wire); err != nil {
		return nil, WrapStageError("input", "invalid_policy", "cannot encode HTTP request", err)
	}
	return &ResolvedRequest{Host: host, Port: uint16(port), Wire: wire.Bytes(),
		RequestHash: SHA256Chunks([]byte("nanofetch:request:v2"), wire.Bytes())}, nil
}
