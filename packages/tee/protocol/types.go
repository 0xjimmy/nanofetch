package protocol

import (
	"encoding/json"
	"fmt"
)

const (
	ProtocolVersion      uint16 = 2
	EvidenceKind                = "raw-nitro-v2"
	PayloadHeaderBytes          = 181
	MaxPolicyBytes              = 128 << 10
	MaxCABundleBytes            = 1 << 20
	MaxAttestationBytes         = 16 << 10
	MaxEvidenceJSONBytes        = 128 << 10
	MaxJobs                     = 16

	DefaultMaxBodyBytes   = 1 << 20
	DefaultMaxHeaderBytes = 16 << 10
	DefaultTimeoutMs      = 10_000
	DefaultMaxChunks      = 4096
	MaxTimeoutMs          = 30_000
)

// StageError classifies any protocol, network, TLS, HTTP, transform, time, or enclave failure
// without ever leaking upstream response bodies.
type StageError struct {
	Stage          string
	Code           string
	Message        string
	UpstreamStatus int
	Err            error
}

func (e *StageError) Error() string {
	if e.UpstreamStatus > 0 {
		return fmt.Sprintf("%s/%s (status=%d): %s", e.Stage, e.Code, e.UpstreamStatus, e.Message)
	}
	return fmt.Sprintf("%s/%s: %s", e.Stage, e.Code, e.Message)
}

func (e *StageError) Unwrap() error { return e.Err }

func NewStageError(stage, code, msg string) *StageError {
	return &StageError{Stage: stage, Code: code, Message: msg}
}

func WrapStageError(stage, code, msg string, err error) *StageError {
	return &StageError{Stage: stage, Code: code, Message: msg, Err: err}
}

type RequestSpec struct {
	Method   string          `json:"method"`
	URL      string          `json:"url"`
	Headers  map[string]any  `json:"headers,omitempty"`
	Body     json.RawMessage `json:"body,omitempty"`
	TLSGroup *string         `json:"tlsGroup,omitempty"`
}

type OutputField struct {
	Name   string        `json:"name,omitempty"`
	Type   string        `json:"type"`
	Expr   string        `json:"expr,omitempty"`
	Scale  *int          `json:"scale,omitempty"`
	MaxLen *int          `json:"maxLen,omitempty"`
	Items  *OutputField  `json:"items,omitempty"`
	Fields []OutputField `json:"fields,omitempty"`
}

type TimeSpec struct {
	Mode                 string  `json:"mode"`
	SourceTimestampExpr  string  `json:"sourceTimestampExpr,omitempty"`
	SourceTimestampUnit  string  `json:"sourceTimestampUnit,omitempty"`
	MaxSourceAgeMs       *uint64 `json:"maxSourceAgeMs,omitempty"`
	MaxClockSkewMs       *uint64 `json:"maxClockSkewMs,omitempty"`
	MaxRequestDurationMs *uint64 `json:"maxRequestDurationMs,omitempty"`
}

type LimitsSpec struct {
	MaxBodyBytes   *int `json:"maxBodyBytes,omitempty"`
	MaxHeaderBytes *int `json:"maxHeaderBytes,omitempty"`
	TimeoutMs      *int `json:"timeoutMs,omitempty"`
}

type FeedPolicy struct {
	Version     int               `json:"version"`
	Name        string            `json:"name"`
	FeedID      string            `json:"feedId"`
	Description string            `json:"description,omitempty"`
	Request     RequestSpec       `json:"request"`
	Extract     map[string]string `json:"extract,omitempty"`
	Output      []OutputField     `json:"output"`
	Time        TimeSpec          `json:"time"`
	Limits      *LimitsSpec       `json:"limits,omitempty"`
}

func (p *FeedPolicy) EffectiveMaxBodyBytes() int {
	if p.Limits != nil && p.Limits.MaxBodyBytes != nil && *p.Limits.MaxBodyBytes > 0 {
		return min(*p.Limits.MaxBodyBytes, DefaultMaxBodyBytes)
	}
	return DefaultMaxBodyBytes
}

func (p *FeedPolicy) EffectiveMaxHeaderBytes() int {
	if p.Limits != nil && p.Limits.MaxHeaderBytes != nil && *p.Limits.MaxHeaderBytes > 0 {
		return min(*p.Limits.MaxHeaderBytes, DefaultMaxHeaderBytes)
	}
	return DefaultMaxHeaderBytes
}

func (p *FeedPolicy) EffectiveTimeoutMs() int {
	if p.Limits != nil && p.Limits.TimeoutMs != nil && *p.Limits.TimeoutMs > 0 {
		return min(*p.Limits.TimeoutMs, MaxTimeoutMs)
	}
	if p.Time.MaxRequestDurationMs != nil && *p.Time.MaxRequestDurationMs > 0 {
		return int(min(*p.Time.MaxRequestDurationMs, MaxTimeoutMs))
	}
	return DefaultTimeoutMs
}

func (p *FeedPolicy) EffectiveMaxDurationMs() uint64 {
	if p.Time.MaxRequestDurationMs != nil && *p.Time.MaxRequestDurationMs > 0 {
		return min(*p.Time.MaxRequestDurationMs, MaxTimeoutMs)
	}
	return uint64(DefaultTimeoutMs)
}

// ResolvedRequest contains the exact HTTP/1.1 bytes sent over the authenticated connection.
type ResolvedRequest struct {
	Host        string
	Port        uint16
	Wire        []byte
	RequestHash [32]byte
}

type PayloadHeader struct {
	Version           uint16
	FeedID            [32]byte
	PolicyHash        [32]byte
	RequestHash       [32]byte
	CaBundleHash      [32]byte
	StartedAtMs       uint64
	HasSourceTime     uint8
	SourceTimestampMs uint64
	Challenge         [32]byte
	ResultLen         uint16
}

// ObserveSuccess carries the signed document and its preimage. JSON encodes the bytes in base64.
type ObserveSuccess struct {
	EvidenceKind     string `json:"evidenceKind"`
	CanonicalPayload []byte `json:"canonicalPayload"`
	AttestationDoc   []byte `json:"attestationDoc"`
}

type ObserveFailure struct {
	Stage          string `json:"stage"`
	Code           string `json:"code"`
	Message        string `json:"message"`
	UpstreamStatus *int   `json:"upstreamStatus,omitempty"`
}

type EnclaveJob struct {
	PolicyJSON         []byte `json:"policyJson"`
	ExpectedPolicyHash string `json:"expectedPolicyHash,omitempty"`
	CaPEM              []byte `json:"caPem"`
	ExpectedCaHash     string `json:"expectedCaHash,omitempty"`
	ChallengeHex       string `json:"challengeHex,omitempty"`
}

type EnclaveReply struct {
	OK      bool            `json:"ok"`
	Success *ObserveSuccess `json:"success,omitempty"`
	Failure *ObserveFailure `json:"failure,omitempty"`
}

type ProxyConnectRequest struct {
	Host string `json:"host"`
	Port uint16 `json:"port"`
}

const MaxZKResponseBytes = 12 << 20 // Base64 JSON envelope with observation and certificate proofs.
