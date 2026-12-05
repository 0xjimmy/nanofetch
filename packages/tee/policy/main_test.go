package main

import (
	"bytes"
	"os"
	"strings"
	"testing"
)

func TestGenerateAndVerifyPolicy(t *testing.T) {
	raw, err := os.ReadFile("../../policies/feeds/binance-futures-btcusdt-mark.json")
	if err != nil {
		t.Fatal(err)
	}

	var out bytes.Buffer
	if err := run([]string{"verify", "-"}, bytes.NewReader(raw), &out); err != nil {
		t.Fatal(err)
	}
	const want = "binance-futures-btcusdt-mark fe8a0a6c833c01b3fdc11ddefbe13d824ff604d6e82f83afd85338e71e2c8b72\n"
	if out.String() != want {
		t.Fatalf("unexpected policy hash: %s", &out)
	}

	draft := bytes.Replace(raw, []byte(`"name": "binance-futures-btcusdt-mark"`), []byte(`"name": "different-mark"`), 1)
	out.Reset()
	if err := run([]string{"verify", "-"}, bytes.NewReader(draft), &out); err == nil {
		t.Fatal("accepted a stale feed ID")
	}
	if err := run([]string{"generate"}, bytes.NewReader(draft), &out); err != nil {
		t.Fatal(err)
	}
	generated := bytes.Clone(out.Bytes())
	out.Reset()
	if err := run([]string{"generate"}, bytes.NewReader(draft), &out); err != nil || !bytes.Equal(out.Bytes(), generated) {
		t.Fatalf("policy generation was not deterministic: %v", err)
	}
	out.Reset()
	if err := run([]string{"verify", "-"}, bytes.NewReader(generated), &out); err != nil || !strings.HasPrefix(out.String(), "different-mark ") {
		t.Fatalf("could not verify generated policy: %s %v", &out, err)
	}
}

func TestPolicyCommandsRejectInvalidInput(t *testing.T) {
	raw, err := os.ReadFile("../../policies/feeds/binance-futures-btcusdt-mark.json")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ name, old, replacement string }{
		{"duplicate key", `"version":`, `"version": 2, "version":`},
		{"unknown field", `"version":`, `"params": {}, "version":`},
		{"exponent", `"version": 1`, `"version": 1e0`},
		{"URL placeholder", "?symbol=BTCUSDT", "?symbol={symbol}"},
		{"parameter expression", "$.markPrice", "$price"},
		{"invalid output type", `"u128"`, `"float"`},
		{"reserved header", `"method":`, `"headers":{"Host":"example.com"}, "method":`},
		{"unsupported TLS group", `"method":`, `"tlsGroup":"unsupported", "method":`},
		{"invalid Unicode", `"version":`, `"bad":"\ud800", "version":`},
		{"duplicate output name", `"name": "markPrice"`, `"name": "symbol"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			invalid := strings.Replace(string(raw), tc.old, tc.replacement, 1)
			if invalid == string(raw) {
				t.Fatal("mutation did not match the policy fixture")
			}
			for _, command := range [][]string{{"verify", "-"}, {"generate"}} {
				var out bytes.Buffer
				if err := run(command, strings.NewReader(invalid), &out); err == nil || out.Len() != 0 {
					t.Fatalf("%v returned %q and error %v", command, &out, err)
				}
			}
		})
	}
}
