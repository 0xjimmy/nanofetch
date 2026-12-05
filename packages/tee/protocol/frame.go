package protocol

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"reflect"
	"strings"
)

// ReadBounded rejects oversize files and messages before decoding their contents.
func ReadBounded(r io.Reader, maxBytes int) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(r, int64(maxBytes)+1))
	if err != nil {
		return nil, err
	}
	if len(data) > maxBytes {
		return nil, fmt.Errorf("input exceeds %d bytes", maxBytes)
	}
	return data, nil
}

func ReadFileBounded(path string, maxBytes int) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return ReadBounded(f, maxBytes)
}

// DecodeObject uses the JSON tags as exact field names. encoding/json alone accepts
// duplicate keys, case-folded field names, missing fields, and null scalar values.
func DecodeObject(raw []byte, dst any) (map[string]any, error) {
	limits := DefaultJSONLimits
	limits.MaxStringBytes = len(raw) // A frame can contain a base64 CA bundle.
	value, err := ParseStrictJSON(raw, limits)
	if err != nil {
		return nil, err
	}
	obj, ok := value.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("expected a JSON object")
	}
	if err := checkJSONShape(obj, reflect.TypeOf(dst).Elem()); err != nil {
		return nil, err
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	return obj, dec.Decode(dst)
}

func checkJSONShape(value any, t reflect.Type) error {
	if t == reflect.TypeFor[json.RawMessage]() || t.Kind() == reflect.Interface {
		return nil // The policy request body can contain any JSON value, including null.
	}
	if value == nil {
		return fmt.Errorf("unexpected null for %s", t)
	}
	if t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	switch t.Kind() {
	case reflect.Struct:
		obj, ok := value.(map[string]any)
		if !ok {
			return fmt.Errorf("expected object for %s", t)
		}
		matched := 0
		for i := range t.NumField() {
			field := t.Field(i)
			name, _, optional := strings.Cut(field.Tag.Get("json"), ",")
			v, present := obj[name]
			if !present {
				if optional {
					continue
				}
				return fmt.Errorf("missing field %s", name)
			}
			if err := checkJSONShape(v, field.Type); err != nil {
				return fmt.Errorf("%s: %w", name, err)
			}
			matched++
		}
		if matched != len(obj) {
			return fmt.Errorf("unknown field in %s", t)
		}
	case reflect.Map:
		if obj, ok := value.(map[string]any); ok {
			for _, item := range obj {
				if err := checkJSONShape(item, t.Elem()); err != nil {
					return err
				}
			}
		}
	case reflect.Slice:
		if t.Elem().Kind() == reflect.Uint8 {
			if _, ok := value.(string); !ok {
				return fmt.Errorf("expected base64 string")
			}
		} else if items, ok := value.([]any); ok {
			for _, item := range items {
				if err := checkJSONShape(item, t.Elem()); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

// Each virtual socket carries one length-prefixed JSON job or relay request.
func WriteJSONFrame(w io.Writer, v any, maxBytes int) error {
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	if len(raw) > maxBytes {
		return fmt.Errorf("frame exceeds %d bytes", maxBytes)
	}
	var header [4]byte
	binary.BigEndian.PutUint32(header[:], uint32(len(raw)))
	if _, err := io.Copy(w, bytes.NewReader(header[:])); err != nil {
		return err
	}
	_, err = io.Copy(w, bytes.NewReader(raw))
	return err
}

func ReadJSONFrame(r io.Reader, dst any, maxBytes int) error {
	var header [4]byte
	if _, err := io.ReadFull(r, header[:]); err != nil {
		return err
	}
	size := binary.BigEndian.Uint32(header[:])
	if size == 0 || uint64(size) > uint64(maxBytes) {
		return fmt.Errorf("invalid frame size %d", size)
	}
	raw := make([]byte, size)
	if _, err := io.ReadFull(r, raw); err != nil {
		return err
	}
	_, err := DecodeObject(raw, dst)
	return err
}
