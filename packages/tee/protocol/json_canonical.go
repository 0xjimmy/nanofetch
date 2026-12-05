package protocol

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

const MaxSafeInt int64 = (1 << 53) - 1

// JSONLimits bounds untrusted upstream JSON parsing inside the enclave.
type JSONLimits struct {
	MaxDepth       int
	MaxTokens      int
	MaxKeyBytes    int
	MaxStringBytes int
	MaxArrayLength int
}

var DefaultJSONLimits = JSONLimits{
	MaxDepth:       32,
	MaxTokens:      262144,
	MaxKeyBytes:    256,
	MaxStringBytes: 65536,
	MaxArrayLength: 16384,
}

// ParseStrictJSON validates UTF-8, rejects duplicate object keys, enforces depth/token bounds,
// preserves exact numeric tokens as json.Number, and rejects trailing bytes after the root value.
func ParseStrictJSON(raw []byte, limits JSONLimits) (any, error) {
	if !utf8.Valid(raw) {
		return nil, NewStageError("transform", "invalid_utf8", "JSON input is not valid UTF-8")
	}
	// encoding/json replaces lone UTF-16 surrogates with U+FFFD, which changes the signed input.
	for i := 0; i+1 < len(raw); i++ {
		if raw[i] != '\\' {
			continue
		}
		i++
		if raw[i] != 'u' || i+4 >= len(raw) {
			continue
		}
		n, err := strconv.ParseUint(string(raw[i+1:i+5]), 16, 16)
		if err != nil || n < 0xd800 || n > 0xdfff {
			continue
		}
		if n >= 0xdc00 || i+10 >= len(raw) || raw[i+5] != '\\' || raw[i+6] != 'u' {
			return nil, NewStageError("transform", "invalid_utf8", "unpaired Unicode surrogate")
		}
		low, err := strconv.ParseUint(string(raw[i+7:i+11]), 16, 16)
		if err != nil || low < 0xdc00 || low > 0xdfff {
			return nil, NewStageError("transform", "invalid_utf8", "unpaired Unicode surrogate")
		}
		i += 10
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()

	tokens := 0
	var readVal func(depth int) (any, error)
	readVal = func(depth int) (any, error) {
		if depth > limits.MaxDepth {
			return nil, NewStageError("transform", "depth_limit", "JSON exceeds max nesting depth")
		}
		tok, err := dec.Token()
		if err != nil {
			return nil, WrapStageError("transform", "invalid_json", "malformed JSON token", err)
		}
		tokens++
		if tokens > limits.MaxTokens {
			return nil, NewStageError("transform", "token_limit", "JSON exceeds max token budget")
		}

		switch v := tok.(type) {
		case json.Delim:
			switch v {
			case '{':
				obj := make(map[string]any)
				for dec.More() {
					kt, err := dec.Token()
					if err != nil {
						return nil, WrapStageError("transform", "invalid_json", "invalid object key", err)
					}
					tokens++
					if tokens > limits.MaxTokens {
						return nil, NewStageError("transform", "token_limit", "JSON exceeds max token budget")
					}
					key, ok := kt.(string)
					if !ok {
						return nil, NewStageError("transform", "invalid_json", "expected string object key")
					}
					if len(key) > limits.MaxKeyBytes {
						return nil, NewStageError("transform", "key_limit", "JSON object key exceeds byte limit")
					}
					if _, dup := obj[key]; dup {
						return nil, NewStageError("transform", "duplicate_key", fmt.Sprintf("duplicate JSON key %q", key))
					}
					val, err := readVal(depth + 1)
					if err != nil {
						return nil, err
					}
					obj[key] = val
				}
				end, err := dec.Token()
				if err != nil || end != json.Delim('}') {
					return nil, NewStageError("transform", "invalid_json", "unclosed JSON object")
				}
				return obj, nil

			case '[':
				arr := make([]any, 0)
				for dec.More() {
					if len(arr) >= limits.MaxArrayLength {
						return nil, NewStageError("transform", "array_limit", "JSON array exceeds max length")
					}
					elem, err := readVal(depth + 1)
					if err != nil {
						return nil, err
					}
					arr = append(arr, elem)
				}
				end, err := dec.Token()
				if err != nil || end != json.Delim(']') {
					return nil, NewStageError("transform", "invalid_json", "unclosed JSON array")
				}
				return arr, nil

			default:
				return nil, NewStageError("transform", "invalid_json", "unexpected JSON delimiter")
			}

		case string:
			if len(v) > limits.MaxStringBytes {
				return nil, NewStageError("transform", "string_limit", "JSON string exceeds byte limit")
			}
			return v, nil

		case bool, nil, json.Number:
			return v, nil

		default:
			return nil, NewStageError("transform", "invalid_json", "unsupported JSON token")
		}
	}

	root, err := readVal(1)
	if err != nil {
		return nil, err
	}
	if extra, err := dec.Token(); err != io.EOF {
		return nil, NewStageError("transform", "invalid_json", fmt.Sprintf("trailing data after root JSON value (%v)", extra))
	}
	return root, nil
}

// compareUTF16 implements RFC 8785 (and JS `<` / `>`) UTF-16 code unit lexicographical ordering.
func compareUTF16(a, b string) int {
	if a == b {
		return 0
	}
	ua := utf16.Encode([]rune(a))
	ub := utf16.Encode([]rune(b))
	n := len(ua)
	if len(ub) < n {
		n = len(ub)
	}
	for i := 0; i < n; i++ {
		if ua[i] < ub[i] {
			return -1
		}
		if ua[i] > ub[i] {
			return 1
		}
	}
	if len(ua) < len(ub) {
		return -1
	}
	if len(ua) > len(ub) {
		return 1
	}
	return 0
}

func writeRFC8785String(buf *bytes.Buffer, s string) {
	buf.WriteByte('"')
	for i := 0; i < len(s); {
		b := s[i]
		if b < 0x20 {
			switch b {
			case '\b':
				buf.WriteString(`\b`)
			case '\t':
				buf.WriteString(`\t`)
			case '\n':
				buf.WriteString(`\n`)
			case '\f':
				buf.WriteString(`\f`)
			case '\r':
				buf.WriteString(`\r`)
			default:
				fmt.Fprintf(buf, `\u%04x`, b)
			}
			i++
			continue
		}
		if b == '"' {
			buf.WriteString(`\"`)
			i++
			continue
		}
		if b == '\\' {
			buf.WriteString(`\\`)
			i++
			continue
		}
		if b < utf8.RuneSelf {
			buf.WriteByte(b)
			i++
			continue
		}
		_, width := utf8.DecodeRuneInString(s[i:])
		buf.WriteString(s[i : i+width])
		i += width
	}
	buf.WriteByte('"')
}

// CanonicalJSON serializes a JSON value per RFC 8785 with safe-integer checks,
// matching @nanofetch/policies canonicalJson byte-for-byte (without HTML-escaping `&`, `<`, `>`).
func CanonicalJSON(v any) ([]byte, error) {
	var buf bytes.Buffer
	if err := writeCanonical(&buf, v); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func writeCanonical(buf *bytes.Buffer, v any) error {
	switch val := v.(type) {
	case nil:
		buf.WriteString("null")
		return nil
	case bool:
		if val {
			buf.WriteString("true")
		} else {
			buf.WriteString("false")
		}
		return nil
	case string:
		writeRFC8785String(buf, val)
		return nil
	case int:
		return writeSafeInt(buf, int64(val))
	case int64:
		return writeSafeInt(buf, val)
	case uint64:
		if val > uint64(MaxSafeInt) {
			return fmt.Errorf("integer %d exceeds max safe JSON integer", val)
		}
		buf.WriteString(strconv.FormatUint(val, 10))
		return nil
	case float64:
		if math.IsNaN(val) || math.IsInf(val, 0) || math.Trunc(val) != val || val < float64(-MaxSafeInt) || val > float64(MaxSafeInt) {
			return fmt.Errorf("JSON number %v must be a safe integer", val)
		}
		if val == 0 {
			buf.WriteByte('0')
			return nil
		}
		buf.WriteString(strconv.FormatInt(int64(val), 10))
		return nil
	case json.Number:
		s := string(val)
		if strings.ContainsAny(s, ".eE") {
			return fmt.Errorf("JSON number %q must be a safe integer without fractional/exponent notation", s)
		}
		i64, err := strconv.ParseInt(s, 10, 64)
		if err != nil || i64 < -MaxSafeInt || i64 > MaxSafeInt {
			return fmt.Errorf("JSON number %q out of safe integer range", s)
		}
		return writeSafeInt(buf, i64)
	case []string:
		buf.WriteByte('[')
		for i, elem := range val {
			if i > 0 {
				buf.WriteByte(',')
			}
			writeRFC8785String(buf, elem)
		}
		buf.WriteByte(']')
		return nil
	case []any:
		buf.WriteByte('[')
		for i, elem := range val {
			if i > 0 {
				buf.WriteByte(',')
			}
			if err := writeCanonical(buf, elem); err != nil {
				return err
			}
		}
		buf.WriteByte(']')
		return nil
	case map[string][]string:
		keys := make([]string, 0, len(val))
		for k := range val {
			keys = append(keys, k)
		}
		sort.Slice(keys, func(i, j int) bool { return compareUTF16(keys[i], keys[j]) < 0 })
		buf.WriteByte('{')
		for i, k := range keys {
			if i > 0 {
				buf.WriteByte(',')
			}
			writeRFC8785String(buf, k)
			buf.WriteByte(':')
			if err := writeCanonical(buf, val[k]); err != nil {
				return err
			}
		}
		buf.WriteByte('}')
		return nil
	case map[string]any:
		keys := make([]string, 0, len(val))
		for k := range val {
			keys = append(keys, k)
		}
		sort.Slice(keys, func(i, j int) bool { return compareUTF16(keys[i], keys[j]) < 0 })
		buf.WriteByte('{')
		for i, k := range keys {
			if i > 0 {
				buf.WriteByte(',')
			}
			writeRFC8785String(buf, k)
			buf.WriteByte(':')
			if err := writeCanonical(buf, val[k]); err != nil {
				return err
			}
		}
		buf.WriteByte('}')
		return nil
	default:
		return fmt.Errorf("unsupported canonical JSON value %T", v)
	}
}

func writeSafeInt(buf *bytes.Buffer, n int64) error {
	if n < -MaxSafeInt || n > MaxSafeInt {
		return fmt.Errorf("integer %d outside safe JSON integer range", n)
	}
	buf.WriteString(strconv.FormatInt(n, 10))
	return nil
}
