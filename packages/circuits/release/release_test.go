package release

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"testing"

	"github.com/0xjimmy/nanofetch/packages/circuits/statement"
	"github.com/go-json-experiment/json/jsontext"
)

func TestManifest(t *testing.T) {
	if b, err := os.ReadFile("../../../docs/schemas/verifier-manifest.schema.json"); err == nil && !bytes.Equal(b, schemaBody) {
		t.Fatal("embedded manifest schema differs from workspace schema")
	}
	raw, err := os.ReadFile("testdata/manifest.json")
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	read := func(b []byte) (*Manifest, error) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, "manifest.json"), b, 0600); err != nil {
			t.Fatal(err)
		}
		v := jsontext.Value(bytes.Clone(b))
		if err := v.Canonicalize(); err != nil {
			t.Fatal(err)
		}
		h := sha256.Sum256(v)
		return ReadManifest(dir, statement.Hex(h[:]))
	}
	m, err := read(raw)
	if err != nil {
		t.Fatal(err)
	}
	if m.Active(m.Activation.From-1) || !m.Active(m.Activation.From) || m.Active(m.Activation.Until) {
		t.Fatal("activation boundary")
	}
	if _, err := ReadManifest(dir, ""); err == nil {
		t.Fatal("missing pin")
	}
	if err := m.CheckFiles(dir); err == nil {
		t.Fatal("missing files")
	}
	for from, to := range map[string]string{
		"sessionIdHi": "sessionIdLo", "registration.pk": "unknown", "641a0321": "641a0322", "02020202": "01010101",
		"keccak256-mod-fr": "sha256", "v0.16.5": "v0.16.4", "576,": "575,",
		"4194303": "4194304", "4194304": "8388608", `"constraints": 4194303`: `"constraints": 2097152`,
	} {
		b := bytes.Replace(raw, []byte(from), []byte(to), 1)
		if _, err := read(b); err == nil {
			t.Error("accepted changed", from)
		}
	}
}

func TestCanonicalExport(t *testing.T) {
	raw, err := os.ReadFile("testdata/manifest.json")
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	var m Manifest
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	for name, pin := range m.Proof.Artifacts {
		if err = os.WriteFile(filepath.Join(dir, name), []byte(name), 0600); err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256([]byte(name))
		raw = bytes.Replace(raw, []byte(`"`+name+`": "`+pin+`"`), []byte(`"`+name+`": "`+statement.Hex(sum[:])+`"`), 1)
	}
	var canonical bytes.Buffer
	if err = ExportManifest(dir, bytes.NewReader(raw), &canonical); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(canonical.Bytes())
	if err = os.WriteFile(filepath.Join(dir, "manifest.json"), raw, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = ReadManifest(dir, statement.Hex(sum[:])); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(dir, "compact.key"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err = ExportManifest(dir, bytes.NewReader(raw), &canonical); err == nil {
		t.Fatal("accepted changed file")
	}
}

func TestReadPinnedAuthenticatesBothPasses(t *testing.T) {
	dir := t.TempDir()
	const name = "registration.pk.raw"
	path := filepath.Join(dir, name)
	data := []byte("key")
	pin := "0x" + ceremonyDigest(data)
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	if err := readPinned(dir, name, pin, func(r io.Reader) (int64, error) {
		n, err := io.Copy(io.Discard, r)
		return n - 1, err
	}); err == nil {
		t.Fatal("accepted a short decode")
	}
	if err := readPinned(dir, name, pin, func(r io.Reader) (int64, error) {
		data[0] ^= 1
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
		return io.Copy(io.Discard, r)
	}); err == nil {
		t.Fatal("accepted a change between passes")
	}
	if err := readPinned(dir, name, pin, func(io.Reader) (int64, error) {
		t.Fatal("decoded before checking the pin")
		return 0, nil
	}); err == nil {
		t.Fatal("accepted an incorrect pin")
	}
}

func TestModularManifest(t *testing.T) {
	var body, schema map[string]any
	for path, dst := range map[string]*map[string]any{"testdata/manifest.json": &body, "verifier-manifest.schema.json": &schema} {
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(raw, dst); err != nil {
			t.Fatal(err)
		}
	}
	defs := schema["$defs"].(map[string]any)
	suites := []any{defs["bls"].(map[string]any)["const"], defs["mlDsa"].(map[string]any)["const"]}
	body["session"] = map[string]any{"domains": body["session"].(map[string]any)["domains"], "keyBinding": "keyset-v1", "sigSuites": suites}
	body["proofs"] = map[string]any{statement.Gnark: body["proof"]}
	delete(body, "proof")
	body["consumers"].(map[string]any)["stellar"] = []any{map[string]string{
		"contractId": "test", "networkPassphrase": "test", "sigSuite": statement.MLDSA,
	}}
	parse := func() (*Manifest, error) {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		var canonical jsontext.Value
		return parseManifest(bytes.NewReader(raw), "", &canonical)
	}
	m, err := parse()
	if err != nil {
		t.Fatal(err)
	}
	if m.Proof.Artifacts["compact.key"] == "" || m.AcceptsKeys(nil) || !m.AcceptsKeys(map[string]string{statement.BLS: "bls", statement.MLDSA: "ml"}) {
		t.Fatal("missing proof or key set pins")
	}
	suites[1] = suites[0]
	if _, err := parse(); err == nil {
		t.Fatal("accepted duplicate suite")
	}
}
