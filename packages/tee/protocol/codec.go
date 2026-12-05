package protocol

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"math/big"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

// ExecuteExtraction runs extract bindings (in deterministic key order or dependency order),
// resolves optional sourceTimestampMs, and packs `output[]` in exact big-endian binary order.
func ExecuteExtraction(
	policy *FeedPolicy,
	rootJSON any,
) (packedResult []byte, hasSourceTime bool, sourceTimestampMs uint64, err error) {
	env := &EvalEnv{
		Root:     rootJSON,
		Bindings: make(map[string]any, len(policy.Extract)),
	}

	// Resolve extract bindings across passes so interdependent bindings (e.g. `idx` -> `ctx: $.1[idx]`)
	// work deterministically regardless of JSON map iteration order.
	if len(policy.Extract) > 0 {
		remaining := make([]string, 0, len(policy.Extract))
		for k := range policy.Extract {
			remaining = append(remaining, k)
		}
		sort.Strings(remaining)
		for len(remaining) > 0 {
			progressed := false
			var nextRemaining []string
			var lastErr error
			for _, name := range remaining {
				val, evalErr := EvalExpr(policy.Extract[name], env)
				if evalErr != nil {
					if se, ok := evalErr.(*StageError); ok && se.Code == "invalid_policy" && strings.Contains(se.Message, "unknown binding") {
						nextRemaining = append(nextRemaining, name)
						lastErr = evalErr
						continue
					}
					return nil, false, 0, evalErr
				}
				env.Bindings[name] = val
				progressed = true
			}
			if !progressed {
				return nil, false, 0, lastErr
			}
			remaining = nextRemaining
		}
	}

	if policy.Time.Mode == "event" {
		tsVal, evalErr := EvalExpr(policy.Time.SourceTimestampExpr, env)
		if evalErr != nil {
			return nil, false, 0, evalErr
		}
		tsBig, convErr := toBigInt(tsVal)
		if convErr != nil || tsBig.Sign() <= 0 || !tsBig.IsUint64() {
			return nil, false, 0, NewStageError("transform", "wrong_type", "sourceTimestampExpr must yield positive u64 integer")
		}
		ts := tsBig.Uint64()
		if policy.Time.SourceTimestampUnit == "s" {
			if ts > ^uint64(0)/1000 {
				return nil, false, 0, NewStageError("transform", "overflow", "source timestamp seconds overflow ms")
			}
			ts *= 1000
		}
		hasSourceTime = true
		sourceTimestampMs = ts
	}

	var buf bytes.Buffer
	for _, field := range policy.Output {
		if encErr := encodeField(&buf, field, env); encErr != nil {
			return nil, false, 0, encErr
		}
	}
	if buf.Len() > 0xffff {
		return nil, false, 0, NewStageError("transform", "overflow", "packed result exceeds u16 max bytes")
	}
	return buf.Bytes(), hasSourceTime, sourceTimestampMs, nil
}

func encodeField(buf *bytes.Buffer, field OutputField, env *EvalEnv) error {
	if buf.Len() >= 0xffff {
		return NewStageError("transform", "overflow", "packed result exceeds u16")
	}
	var val any
	var err error
	if field.Expr != "" {
		val, err = EvalExpr(field.Expr, env)
		if err != nil {
			return err
		}
	}
	if field.Type == "struct" {
		root := env.Root
		if field.Expr != "" {
			env.Root = val
		}
		defer func() { env.Root = root }()
		for _, child := range field.Fields {
			if err := encodeField(buf, child, env); err != nil {
				return err
			}
		}
		return nil
	}

	switch field.Type {
	case "u8", "u16", "u32", "u64", "u128":
		bits := intBitWidth(field.Type)
		bi, err := toBigInt(val)
		if err != nil {
			return err
		}
		maxVal := new(big.Int).Sub(new(big.Int).Lsh(big.NewInt(1), uint(bits)), big.NewInt(1))
		if bi.Sign() < 0 || bi.Cmp(maxVal) > 0 {
			return NewStageError("transform", "overflow", fmt.Sprintf("value %s overflows %s", bi.String(), field.Type))
		}
		raw := make([]byte, bits/8)
		bi.FillBytes(raw)
		buf.Write(raw)
		return nil

	case "i8", "i16", "i32", "i64", "i128":
		bits := intBitWidth(field.Type)
		bi, err := toBigInt(val)
		if err != nil {
			return err
		}
		half := new(big.Int).Lsh(big.NewInt(1), uint(bits-1))
		minVal := new(big.Int).Neg(half)
		maxVal := new(big.Int).Sub(half, big.NewInt(1))
		if bi.Cmp(minVal) < 0 || bi.Cmp(maxVal) > 0 {
			return NewStageError("transform", "overflow", fmt.Sprintf("value %s overflows %s", bi.String(), field.Type))
		}
		enc := new(big.Int).Set(bi)
		if enc.Sign() < 0 {
			mod := new(big.Int).Lsh(big.NewInt(1), uint(bits))
			enc.Add(enc, mod)
		}
		raw := make([]byte, bits/8)
		enc.FillBytes(raw)
		buf.Write(raw)
		return nil

	case "bool":
		b, ok := val.(bool)
		if !ok {
			return NewStageError("transform", "wrong_type", "expected boolean value")
		}
		if b {
			buf.WriteByte(1)
		} else {
			buf.WriteByte(0)
		}
		return nil

	case "address":
		raw, err := parseHexBytesExact(val, 20)
		if err != nil {
			return err
		}
		buf.Write(raw)
		return nil

	case "utf8":
		s, ok := val.(string)
		if !ok || !utf8.ValidString(s) {
			return NewStageError("transform", "wrong_type", "expected utf8 string")
		}
		if field.MaxLen != nil && len(s) > *field.MaxLen {
			return NewStageError("transform", "overflow", fmt.Sprintf("utf8 field %q exceeds maxLen %d", field.Name, *field.MaxLen))
		}
		if len(s)+buf.Len()+2 > 0xffff {
			return NewStageError("transform", "overflow", "utf8 exceeds u16 length")
		}
		var lp2 [2]byte
		binary.BigEndian.PutUint16(lp2[:], uint16(len(s)))
		buf.Write(lp2[:])
		buf.WriteString(s)
		return nil

	case "bytes":
		raw, err := parseHexBytesVar(val)
		if err != nil {
			return err
		}
		if field.MaxLen != nil && len(raw) > *field.MaxLen {
			return NewStageError("transform", "overflow", fmt.Sprintf("bytes field %q exceeds maxLen %d", field.Name, *field.MaxLen))
		}
		if len(raw)+buf.Len()+2 > 0xffff {
			return NewStageError("transform", "overflow", "bytes exceeds u16 length")
		}
		var lp2 [2]byte
		binary.BigEndian.PutUint16(lp2[:], uint16(len(raw)))
		buf.Write(lp2[:])
		buf.Write(raw)
		return nil

	case "list":
		arr, ok := val.([]any)
		if !ok {
			return NewStageError("transform", "wrong_type", "expected array for list output")
		}
		if field.MaxLen != nil && len(arr) > *field.MaxLen {
			return NewStageError("transform", "overflow", "list exceeds maxLen")
		}
		if len(arr) > 0xffff {
			return NewStageError("transform", "overflow", "list exceeds u16 count")
		}
		var lp2 [2]byte
		binary.BigEndian.PutUint16(lp2[:], uint16(len(arr)))
		buf.Write(lp2[:])
		root := env.Root
		defer func() { env.Root = root }()
		for _, elem := range arr {
			env.Root = elem
			if err := encodeField(buf, *field.Items, env); err != nil {
				return err
			}
		}
		return nil

	default:
		m := fixedBytesRE.FindStringSubmatch(field.Type)
		if m == nil {
			return NewStageError("input", "invalid_policy", fmt.Sprintf("unsupported output type %q", field.Type))
		}
		n, _ := strconv.Atoi(m[1])
		raw, err := parseHexBytesExact(val, n)
		if err != nil {
			return err
		}
		buf.Write(raw)
		return nil
	}
}

func intBitWidth(t string) int {
	n, _ := strconv.Atoi(t[1:])
	return n
}

func parseHexBytesVar(val any) ([]byte, error) {
	s, ok := val.(string)
	if !ok {
		return nil, NewStageError("transform", "wrong_type", "expected hex string for bytes")
	}
	s = strings.TrimPrefix(strings.ToLower(s), "0x")
	if len(s)%2 != 0 {
		return nil, NewStageError("transform", "wrong_type", "odd-length hex string")
	}
	raw, err := hex.DecodeString(s)
	if err != nil {
		return nil, NewStageError("transform", "wrong_type", "invalid hex bytes")
	}
	return raw, nil
}

func parseHexBytesExact(val any, n int) ([]byte, error) {
	raw, err := parseHexBytesVar(val)
	if err != nil {
		return nil, err
	}
	if len(raw) != n {
		return nil, NewStageError("transform", "wrong_type", fmt.Sprintf("expected %d bytes, got %d", n, len(raw)))
	}
	return raw, nil
}

// EncodeCanonicalPayload serializes the 181-byte header followed by packedResultBytes.
func EncodeCanonicalPayload(h PayloadHeader, packedResult []byte) ([]byte, error) {
	if h.Version != ProtocolVersion || h.StartedAtMs == 0 {
		return nil, fmt.Errorf("invalid payload version or start time")
	}
	if h.HasSourceTime > 1 {
		return nil, fmt.Errorf("hasSourceTime must be 0 or 1")
	}
	if h.HasSourceTime == 0 && h.SourceTimestampMs != 0 {
		return nil, fmt.Errorf("sourceTimestampMs must be 0 when hasSourceTime == 0")
	}
	if len(packedResult) > 0xffff {
		return nil, fmt.Errorf("packedResult exceeds u16 max length")
	}
	h.ResultLen = uint16(len(packedResult))

	out := make([]byte, PayloadHeaderBytes+len(packedResult))
	binary.BigEndian.PutUint16(out[0:2], h.Version)
	copy(out[2:34], h.FeedID[:])
	copy(out[34:66], h.PolicyHash[:])
	copy(out[66:98], h.RequestHash[:])
	copy(out[98:130], h.CaBundleHash[:])
	binary.BigEndian.PutUint64(out[130:138], h.StartedAtMs)
	out[138] = h.HasSourceTime
	binary.BigEndian.PutUint64(out[139:147], h.SourceTimestampMs)
	copy(out[147:179], h.Challenge[:])
	binary.BigEndian.PutUint16(out[179:181], h.ResultLen)
	copy(out[181:], packedResult)
	return out, nil
}

// DecodeCanonicalPayload parses the 181-byte header and decodes packedResultBytes against outputSchema,
// rejecting truncated or trailing bytes.
func DecodeCanonicalPayload(raw []byte, outputSchema []OutputField) (*PayloadHeader, map[string]any, error) {
	if len(raw) < PayloadHeaderBytes {
		return nil, nil, fmt.Errorf("payload shorter than %d-byte header (%d bytes)", PayloadHeaderBytes, len(raw))
	}
	var h PayloadHeader
	h.Version = binary.BigEndian.Uint16(raw[0:2])
	if h.Version != ProtocolVersion {
		return nil, nil, fmt.Errorf("unsupported payload version %d", h.Version)
	}
	copy(h.FeedID[:], raw[2:34])
	copy(h.PolicyHash[:], raw[34:66])
	copy(h.RequestHash[:], raw[66:98])
	copy(h.CaBundleHash[:], raw[98:130])
	h.StartedAtMs = binary.BigEndian.Uint64(raw[130:138])
	h.HasSourceTime = raw[138]
	if h.HasSourceTime > 1 {
		return nil, nil, fmt.Errorf("invalid hasSourceTime flag %d", h.HasSourceTime)
	}
	h.SourceTimestampMs = binary.BigEndian.Uint64(raw[139:147])
	if h.HasSourceTime == 0 && h.SourceTimestampMs != 0 {
		return nil, nil, fmt.Errorf("nonzero sourceTimestampMs with hasSourceTime == 0")
	}
	copy(h.Challenge[:], raw[147:179])
	h.ResultLen = binary.BigEndian.Uint16(raw[179:181])

	body := raw[PayloadHeaderBytes:]
	if len(body) != int(h.ResultLen) {
		return nil, nil, fmt.Errorf("payload body length %d != resultLen %d", len(body), h.ResultLen)
	}

	off := 0
	decoded := make(map[string]any, len(outputSchema))
	for _, field := range outputSchema {
		val, nextOff, err := decodeField(body, off, field)
		if err != nil {
			return nil, nil, err
		}
		decoded[field.Name] = val
		off = nextOff
	}
	if off != len(body) {
		return nil, nil, fmt.Errorf("trailing %d bytes unconsumed in payload body", len(body)-off)
	}
	return &h, decoded, nil
}

func decodeField(b []byte, off int, field OutputField) (any, int, error) {
	need := func(n int) error {
		if off+n > len(b) {
			return fmt.Errorf("truncated payload decoding %s", field.Name)
		}
		return nil
	}

	switch field.Type {
	case "struct":
		sub := make(map[string]any, len(field.Fields))
		for _, child := range field.Fields {
			v, nextOff, err := decodeField(b, off, child)
			if err != nil {
				return nil, off, err
			}
			sub[child.Name] = v
			off = nextOff
		}
		return sub, off, nil

	case "u8", "u16", "u32", "u64", "u128":
		n := intBitWidth(field.Type) / 8
		if err := need(n); err != nil {
			return nil, off, err
		}
		bi := new(big.Int).SetBytes(b[off : off+n])
		return bi.String(), off + n, nil

	case "i8", "i16", "i32", "i64", "i128":
		bits := intBitWidth(field.Type)
		n := bits / 8
		if err := need(n); err != nil {
			return nil, off, err
		}
		bi := new(big.Int).SetBytes(b[off : off+n])
		if b[off]&0x80 != 0 {
			mod := new(big.Int).Lsh(big.NewInt(1), uint(bits))
			bi.Sub(bi, mod)
		}
		return bi.String(), off + n, nil

	case "bool":
		if err := need(1); err != nil {
			return nil, off, err
		}
		if b[off] > 1 {
			return nil, off, fmt.Errorf("invalid bool byte %d", b[off])
		}
		return b[off] == 1, off + 1, nil

	case "address":
		if err := need(20); err != nil {
			return nil, off, err
		}
		return "0x" + hex.EncodeToString(b[off:off+20]), off + 20, nil

	case "utf8":
		if err := need(2); err != nil {
			return nil, off, err
		}
		ln := int(binary.BigEndian.Uint16(b[off : off+2]))
		off += 2
		if field.MaxLen != nil && ln > *field.MaxLen {
			return nil, off, fmt.Errorf("utf8 length %d > maxLen %d", ln, *field.MaxLen)
		}
		if err := need(ln); err != nil {
			return nil, off, err
		}
		s := string(b[off : off+ln])
		if !utf8.ValidString(s) {
			return nil, off, fmt.Errorf("invalid utf8 bytes in payload")
		}
		return s, off + ln, nil

	case "bytes":
		if err := need(2); err != nil {
			return nil, off, err
		}
		ln := int(binary.BigEndian.Uint16(b[off : off+2]))
		off += 2
		if field.MaxLen != nil && ln > *field.MaxLen {
			return nil, off, fmt.Errorf("bytes length %d > maxLen %d", ln, *field.MaxLen)
		}
		if err := need(ln); err != nil {
			return nil, off, err
		}
		return "0x" + hex.EncodeToString(b[off:off+ln]), off + ln, nil

	case "list":
		if err := need(2); err != nil {
			return nil, off, err
		}
		cnt := int(binary.BigEndian.Uint16(b[off : off+2]))
		off += 2
		if field.MaxLen != nil && cnt > *field.MaxLen {
			return nil, off, fmt.Errorf("list count %d > maxLen %d", cnt, *field.MaxLen)
		}
		if cnt > len(b)-off {
			return nil, off, fmt.Errorf("list count exceeds remaining bytes")
		}
		items := make([]any, cnt)
		for i := 0; i < cnt; i++ {
			v, nextOff, err := decodeField(b, off, *field.Items)
			if err != nil {
				return nil, off, err
			}
			items[i] = v
			off = nextOff
		}
		return items, off, nil

	default:
		m := fixedBytesRE.FindStringSubmatch(field.Type)
		if m == nil {
			return nil, off, fmt.Errorf("unsupported type %q", field.Type)
		}
		n, _ := strconv.Atoi(m[1])
		if err := need(n); err != nil {
			return nil, off, err
		}
		return "0x" + hex.EncodeToString(b[off:off+n]), off + n, nil
	}
}
