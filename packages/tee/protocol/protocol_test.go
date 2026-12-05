package protocol

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha512"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"math/big"
	"os"
	"path/filepath"
	"testing"
	"time"

	"bytes"
	"github.com/fxamacker/cbor/v2"
	"strings"
)

func TestAWSNitroRootFingerprint(t *testing.T) {
	_, fp, err := ParseAWSNitroRoot()
	if err != nil {
		t.Fatalf("ParseAWSNitroRoot failed: %v", err)
	}
	const want = "641a0321a3e244efe456463195d606317ed7cdcc3c1756e09893f3c68f79bb5b"
	if got := hex.EncodeToString(fp[:]); got != want {
		t.Fatalf("AWS Nitro root SHA-256 = %s, want %s", got, want)
	}
}

func TestFixedRequestBytes(t *testing.T) {
	raw, err := os.ReadFile("../../policies/feeds/binance-spot-btcusdt-last.json")
	if err != nil {
		t.Fatal(err)
	}
	p, _, err := LoadAndHashPolicy(raw)
	if err != nil {
		t.Fatal(err)
	}
	request, err := ResolveRequest(p)
	if err != nil {
		t.Fatal(err)
	}
	want := "GET /api/v3/trades?symbol=BTCUSDT&limit=1 HTTP/1.1\r\nHost: api.binance.com\r\nUser-Agent: NanoFetch/2\r\nConnection: close\r\nAccept-Encoding: identity\r\n\r\n"
	if string(request.Wire) != want || request.RequestHash != SHA256Chunks([]byte("nanofetch:request:v2"), []byte(want)) {
		t.Fatalf("unexpected wire request: %q", request.Wire)
	}
	p.Request = RequestSpec{Method: "POST", URL: "https://example.org:8443", Body: []byte("null")}
	req, err := ResolveRequest(p)
	if err != nil || req.Port != 8443 || !strings.Contains(string(req.Wire), "Host: example.org:8443\r\n") || !bytes.HasSuffix(req.Wire, []byte("\r\n\r\nnull")) {
		t.Fatalf("POST null: %v %v", req, err)
	}
	for _, name := range []string{"HOST", "Content-Length", "Transfer-Encoding", "User-Agent", "Connection", "accept-encoding"} {
		p.Request.Headers = map[string]any{name: "host supplied"}
		if _, err := ResolveRequest(p); err == nil {
			t.Fatalf("accepted reserved header %s", name)
		}
	}
	legacy, _ := os.ReadFile("testdata/binance-spot-trade.json")
	if _, _, err := LoadAndHashPolicy(legacy); err == nil {
		t.Fatal("accepted parameterized policy")
	}
}

func TestExtractionAndPayloadCodec(t *testing.T) {
	p := FeedPolicy{Time: TimeSpec{Mode: "fetch"}, Output: []OutputField{
		{Name: "items", Type: "list", Expr: "$.quotes", Items: &OutputField{Type: "struct", Fields: []OutputField{
			{Name: "mark", Type: "i128", Expr: "dec($.price, 2)"}, {Name: "id", Type: "bytes2", Expr: "$.id"},
		}}},
		{Name: "round", Type: "i8", Expr: "div_half_even(-15, 2)"},
		{Name: "ok", Type: "bool", Expr: "$.ok"},
	}}
	root, err := ParseStrictJSON([]byte(`{"quotes":[{"price":"-1.25","id":"0x0102"},{"price":2,"id":"0x0304"}],"ok":true}`), DefaultJSONLimits)
	if err != nil {
		t.Fatal(err)
	}
	result, _, _, err := ExecuteExtraction(&p, root)
	if err != nil {
		t.Fatal(err)
	}
	want := "0002ffffffffffffffffffffffffffffff830102000000000000000000000000000000c80304f801"
	if hex.EncodeToString(result) != want {
		t.Fatalf("result: %x", result)
	}
	content, err := EncodeCanonicalPayload(PayloadHeader{Version: 2, StartedAtMs: 256}, result)
	if err != nil {
		t.Fatal(err)
	}
	h, decoded, err := DecodeCanonicalPayload(content, p.Output)
	if err != nil || h.StartedAtMs != 256 || decoded["round"] != "-8" {
		t.Fatalf("round trip: %v %v %v", h, decoded, err)
	}
	for _, malformed := range [][]byte{content[:len(content)-1], append(bytes.Clone(content), 0)} {
		if _, _, err := DecodeCanonicalPayload(malformed, p.Output); err == nil {
			t.Fatal("accepted malformed payload")
		}
	}
	for _, raw := range []string{`{"a":1,"a":2}`, `"\ud800"`, `"\udfff"`, `{} null`} {
		if _, err := ParseStrictJSON([]byte(raw), DefaultJSONLimits); err == nil {
			t.Fatalf("accepted %s", raw)
		}
	}
	for _, raw := range []string{`"\ud83d\ude42"`, `"\\ud800"`} {
		if _, err := ParseStrictJSON([]byte(raw), DefaultJSONLimits); err != nil {
			t.Fatal(err)
		}
	}
	arr, _ := ParseStrictJSON([]byte(`[{"id":"7"},{"id":7}]`), DefaultJSONLimits)
	v, err := EvalExpr("find_index($, .id == 7)", &EvalEnv{Root: arr})
	if err != nil || v.(*big.Int).Int64() != 1 {
		t.Fatalf("typed selector: %v %v", v, err)
	}
}

func TestCOSEAttestation(t *testing.T) {
	rootPriv, _ := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	now := time.UnixMilli(1_750_000_000_000)
	rootTmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "Test Nitro Root"},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.Add(24 * time.Hour),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature,
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	rootDER, err := x509.CreateCertificate(rand.Reader, rootTmpl, rootTmpl, &rootPriv.PublicKey, rootPriv)
	if err != nil {
		t.Fatalf("create root cert: %v", err)
	}
	rootCert, _ := x509.ParseCertificate(rootDER)

	leafPriv, _ := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	leafTmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(2),
		Subject:               pkix.Name{CommonName: "Test Enclave Leaf"},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.Add(2 * time.Hour),
		KeyUsage:              x509.KeyUsageDigitalSignature,
		BasicConstraintsValid: true,
	}
	leafDER, err := x509.CreateCertificate(rand.Reader, leafTmpl, rootCert, &leafPriv.PublicKey, rootPriv)
	if err != nil {
		t.Fatalf("create leaf cert: %v", err)
	}

	pcr := make([]byte, 48)
	pcr[0] = 0xaa
	payloadMap := map[string]any{
		"module_id":   "i-test-enc",
		"digest":      "SHA384",
		"timestamp":   uint64(now.UnixMilli()),
		"pcrs":        map[uint64][]byte{0: pcr, 1: pcr, 2: pcr},
		"certificate": leafDER,
		"cabundle":    [][]byte{rootDER},
		"user_data":   []byte("hello"),
		"nonce":       make([]byte, 32),
	}
	protBytes, _ := cbor.Marshal(map[int]int{1: -35})
	payloadBytes, _ := cbor.Marshal(payloadMap)
	sigStructBytes, _ := cbor.Marshal([]any{"Signature1", protBytes, []byte{}, payloadBytes})
	digest := sha512.Sum384(sigStructBytes)
	r, s, _ := ecdsa.Sign(rand.Reader, leafPriv, digest[:])
	sig96 := make([]byte, 96)
	r.FillBytes(sig96[0:48])
	s.FillBytes(sig96[48:96])

	coseDoc, _ := cbor.Marshal(cbor.Tag{Number: 18, Content: []any{protBytes, map[any]any{}, payloadBytes, sig96}})
	verified, err := VerifyAttestationDoc(coseDoc, rootCert)
	if err != nil {
		t.Fatalf("VerifyAttestationDoc failed: %v", err)
	}
	if verified.TimestampMs != uint64(now.UnixMilli()) || string(verified.UserData) != "hello" {
		t.Fatalf("unexpected verified attestation: %#v", verified)
	}

	// Wrong root must reject.
	awsRoot, _, _ := ParseAWSNitroRoot()
	if _, err := VerifyAttestationDoc(coseDoc, awsRoot); err == nil {
		t.Fatalf("expected wrong root cert to fail verification")
	}
	for _, invalid := range [][]byte{append(bytes.Clone(coseDoc), 0), append([]byte{0xd2}, coseDoc...), coseDoc[:len(coseDoc)-1]} {
		if _, err := VerifyAttestationDoc(invalid, rootCert); err == nil {
			t.Fatal("accepted malformed document")
		}
	}
	coseDoc[len(coseDoc)-1] ^= 1
	if _, err := VerifyAttestationDoc(coseDoc, rootCert); err == nil {
		t.Fatal("accepted invalid Nitro signature")
	}

}

func TestFixedPricePolicies(t *testing.T) {
	const premium = `{"symbol":"BTCUSDT","markPrice":"2","indexPrice":"3","time":1000}`
	const ticker = `{"symbol":"BTCUSDT","bidPrice":"4","askPrice":"5","time":1000}`
	const lighterMarket = `{"order_book_details":[{"market_id":0},{"market_id":1,"symbol":"BTC","mark_price":"2","index_price":"3","last_trade_price":1.25}]}`
	const lighterBook = `{"bids":[{"price":"4"}],"asks":[{"price":"5"}]}`
	const contexts = `[{"universe":[{"name":"ETH"},{"name":"BTC"}]},[{},{"markPx":"2","oraclePx":"3"}]]`
	const levels = `{"coin":"BTC","time":1000,"levels":[[{"px":"4"},{"px":"2"}],[{"px":"5"},{"px":"9"}]]}`
	cases := []struct {
		name, response, field, scaled string
		event                         bool
	}{
		{"binance-futures-btcusdt-mark", premium, "markPrice", "200000000", true},
		{"binance-futures-btcusdt-index", premium, "indexPrice", "300000000", true},
		{"binance-futures-btcusdt-last", `{"symbol":"BTCUSDT","price":"1","time":1000}`, "lastPrice", "100000000", true},
		{"binance-futures-btcusdt-bid", ticker, "bidPrice", "400000000", true},
		{"binance-futures-btcusdt-ask", ticker, "askPrice", "500000000", true},
		{"binance-spot-btcusdt-last", `[{"price":"1","time":1000}]`, "lastPrice", "100000000", true},
		{"binance-spot-btcusdt-bid", ticker, "bidPrice", "400000000", false},
		{"binance-spot-btcusdt-ask", ticker, "askPrice", "500000000", false},
		{"lighter-perp-btc-mark", lighterMarket, "markPrice", "200000000", false},
		{"lighter-perp-btc-index", lighterMarket, "indexPrice", "300000000", false},
		{"lighter-perp-btc-last", lighterMarket, "lastPrice", "125000000", false},
		{"lighter-perp-btc-bid", lighterBook, "bidPrice", "400000000", false},
		{"lighter-perp-btc-ask", lighterBook, "askPrice", "500000000", false},
		{"hyperliquid-perp-btc-mark", contexts, "markPrice", "200000000", false},
		{"hyperliquid-perp-btc-oracle", contexts, "oraclePrice", "300000000", false},
		{"hyperliquid-perp-btc-last", `[{"coin":"BTC","px":"1","time":1000},{"coin":"BTC","px":"7","time":900}]`, "lastPrice", "100000000", true},
		{"hyperliquid-perp-btc-bid", levels, "bidPrice", "400000000", true},
		{"hyperliquid-perp-btc-ask", levels, "askPrice", "500000000", true},
	}
	// Policy hashes from packages/policies/scripts/verify.ts.
	wantHashes := map[string]string{
		"binance-futures-btcusdt-ask":   "c9cc52bde7a362be66bec59a8d95b611148cc49e6a72a3e3fe7a1cb6a96f50b9",
		"binance-futures-btcusdt-bid":   "d146345830ff70ce9a309804e517fd15289522929c9edddf5404f93223c6fe3e",
		"binance-futures-btcusdt-index": "f18791e1d7a3dce3992eac8aaf67dd1d5f1516975a73454829c093077eb4923f",
		"binance-futures-btcusdt-last":  "6f45e1f2d0b9739550bcf683a58eba791ccd2a627813576bbee087dc41b393bc",
		"binance-futures-btcusdt-mark":  "fe8a0a6c833c01b3fdc11ddefbe13d824ff604d6e82f83afd85338e71e2c8b72",
		"binance-spot-btcusdt-ask":      "dbf0f4405540d58b88118e4389d37ddc68313a5c7678e253341a0f3dfe9c1f43",
		"binance-spot-btcusdt-bid":      "2f28834e8067d95780b6de61690044c7ebe6c46e8277e245aa381cae34d36067",
		"binance-spot-btcusdt-last":     "0b13b2a6fadbd7b6fd9f2739c1ff77faef3a4d9ad3b614ae0059e40f4580f622",
		"hyperliquid-perp-btc-ask":      "1dd752d441a4f1750cf05436eba464d3b79b58a77cff7bd6c648a76f914c39d3",
		"hyperliquid-perp-btc-bid":      "28a6e77c3e0b36ee5a891e579ce7a1b2ac05f0496de943474eb2d8fb3fc0bd24",
		"hyperliquid-perp-btc-last":     "09537fd9f2fc22b0eb2d8a32cc1b718c02c3ba5efcd47052144176dce22ade18",
		"hyperliquid-perp-btc-mark":     "60543edb337fe8aeb338d8629225d227c25963fe00cd3d47e8143f51894e9636",
		"hyperliquid-perp-btc-oracle":   "c907a62f45e22324bc133effd2bf6dec8dfca108cb5c06f80b7b1c19a26d7bfd",
		"lighter-perp-btc-ask":          "96edbbda967be8b91398dd73cbbe6b0ff58d5a8b830b5290486eb6212b7fb6d7",
		"lighter-perp-btc-bid":          "ef4a995b5f1493a7e7eaf283a5705a4a52dd328d696edcd1e71f470116f48f89",
		"lighter-perp-btc-index":        "36716236b665def6a1efa14355808dda0958214c64c769f121c718e4316a8d24",
		"lighter-perp-btc-last":         "a8af2a253f5fb8e34d250046d8bd3de3c856abd9bf36680ae2a5d62e3a0dc894",
		"lighter-perp-btc-mark":         "51355f7f540db6e8ea96d3f9677faa431490235e7b0102017bea2837056e256f",
	}
	files, err := filepath.Glob("../../policies/feeds/*.json")
	if err != nil || len(files) != len(cases) {
		t.Fatalf("cases=%d feeds=%d error=%v", len(cases), len(files), err)
	}
	for _, tc := range cases {
		raw, err := os.ReadFile(filepath.Join("..", "..", "policies", "feeds", tc.name+".json"))
		if err != nil {
			t.Fatal(err)
		}
		policy, hash, err := LoadAndHashPolicy(raw)
		if err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		if hex.EncodeToString(hash[:]) != wantHashes[tc.name] {
			t.Fatal("fixed policy hash differs from TypeScript")
		}
		_, err = ResolveRequest(policy)
		if err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		root, err := ParseStrictJSON([]byte(tc.response), DefaultJSONLimits)
		if err != nil {
			t.Fatal(err)
		}
		packed, event, timestamp, err := ExecuteExtraction(policy, root)
		if err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		content, err := EncodeCanonicalPayload(PayloadHeader{Version: 2, StartedAtMs: 1000}, packed)
		if err != nil {
			t.Fatal(err)
		}
		_, decoded, err := DecodeCanonicalPayload(content, policy.Output)
		if err != nil || decoded[tc.field] != tc.scaled || event != tc.event || (event && timestamp != 1000) {
			t.Fatalf("%s: result=%v event=%v time=%d error=%v", tc.name, decoded, event, timestamp, err)
		}
	}
}

func TestSignedTimeBounds(t *testing.T) {
	age, skew, duration := uint64(50), uint64(5), uint64(10)
	p := FeedPolicy{Time: TimeSpec{Mode: "event", MaxSourceAgeMs: &age, MaxClockSkewMs: &skew, MaxRequestDurationMs: &duration}}
	h := PayloadHeader{StartedAtMs: 100, HasSourceTime: 1}
	for _, tc := range []struct {
		observed, source uint64
		valid            bool
	}{
		{110, 60, true}, {110, 59, false}, {110, 115, true}, {110, 116, false}, {99, 99, false}, {111, 111, false}, {110, 0, false},
	} {
		h.SourceTimestampMs = tc.source
		if err := CheckObservationTime(&p, &h, tc.observed); (err == nil) != tc.valid {
			t.Fatalf("observed=%d source=%d: %v", tc.observed, tc.source, err)
		}
	}
}
