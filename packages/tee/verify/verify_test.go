package main

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha512"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
)

func freeTCPAddr(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()
	return addr
}

func TestEnclaveAttestationAndParentRequiresProof(t *testing.T) {
	tmpDir := t.TempDir()
	binDir := filepath.Join(tmpDir, "bin")
	caDir := filepath.Join(tmpDir, "ca")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(caDir, 0o755); err != nil {
		t.Fatal(err)
	}

	// Build enclave & parent test binaries.
	enclaveBin := filepath.Join(binDir, "enclave")
	parentBin := filepath.Join(binDir, "parent")
	for _, b := range [][2]string{{enclaveBin, "../enclave"}, {parentBin, "../parent"}} {
		cmd := exec.Command("go", "build", "-o", b[0], b[1])
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("build %s failed: %v\n%s", b[1], err, string(out))
		}
	}

	// Start local TLS 1.3 upstream fixture for api.binance.com.
	now := time.Now().UTC()
	caPriv, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	caTmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "Fixture HTTPS Root"},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.Add(24 * time.Hour),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature,
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	caDER, _ := x509.CreateCertificate(rand.Reader, caTmpl, caTmpl, &caPriv.PublicKey, caPriv)
	caCert, _ := x509.ParseCertificate(caDER)
	caPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER})
	if err := os.WriteFile(filepath.Join(caDir, "cacert-2026-12-03.pem"), caPEM, 0o644); err != nil {
		t.Fatal(err)
	}

	srvPriv, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	srvTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(2),
		Subject:      pkix.Name{CommonName: "api.binance.com"},
		DNSNames:     []string{"api.binance.com"},
		NotBefore:    now.Add(-time.Hour),
		NotAfter:     now.Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	srvDER, _ := x509.CreateCertificate(rand.Reader, srvTmpl, caCert, &srvPriv.PublicKey, caPriv)
	srvPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srvDER})
	privDER, _ := x509.MarshalECPrivateKey(srvPriv)
	privPEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: privDER})
	pair, err := tls.X509KeyPair(srvPEM, privPEM)
	if err != nil {
		t.Fatal(err)
	}

	upstreamLn, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{
		Certificates: []tls.Certificate{pair},
		MinVersion:   tls.VersionTLS13,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer upstreamLn.Close()

	mux := http.NewServeMux()
	mux.HandleFunc("/api/v3/trades", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.RawQuery != "symbol=BTCUSDT&limit=1" || r.Host != "api.binance.com" || r.UserAgent() != "NanoFetch/2" || r.Header.Get("Accept-Encoding") != "identity" || !r.Close {
			http.Error(w, "unexpected request", 400)
			return
		}
		body := fmt.Sprintf(`[{"id":99,"price":"98765.43210000","time":%d}]`, time.Now().UnixMilli()-500)
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Content-Length", fmt.Sprintf("%d", len(body)))
		_, _ = w.Write([]byte(body))
	})
	upSrv := &http.Server{Handler: mux}
	go func() { _ = upSrv.Serve(upstreamLn) }()
	defer upSrv.Close()

	enclaveAddr := freeTCPAddr(t)
	proxyAddr := freeTCPAddr(t)
	parentHTTPAddr := freeTCPAddr(t)
	devRootPath := filepath.Join(tmpDir, "dev-nitro-root.pem")
	feedsDir := filepath.Join("..", "..", "policies", "feeds")

	enclaveCmd := exec.Command(enclaveBin,
		"-listen-tcp", enclaveAddr,
		"-relay-tcp", proxyAddr,
		"-dev-root-out", devRootPath,
	)
	if err := enclaveCmd.Start(); err != nil {
		t.Fatalf("start enclave: %v", err)
	}
	t.Cleanup(func() { _ = enclaveCmd.Process.Kill(); _, _ = enclaveCmd.Process.Wait() })

	parentCmd := exec.Command(parentBin,
		"-listen", parentHTTPAddr,
		"-enclave-tcp", enclaveAddr,
		"-proxy-tcp", proxyAddr,
		"-dev-remap", "api.binance.com:443="+upstreamLn.Addr().String(),
		"-ca-dir", caDir,
	)
	parentCmd.Dir = ".." // Start the parent from packages/tee and use its default policy path.
	if err := parentCmd.Start(); err != nil {
		t.Fatalf("start parent: %v", err)
	}
	t.Cleanup(func() { _ = parentCmd.Process.Kill(); _, _ = parentCmd.Process.Wait() })

	// Wait for /health.
	ready := false
	for i := 0; i < 40; i++ {
		resp, err := http.Get("http://" + parentHTTPAddr + "/health")
		if err == nil && resp.StatusCode == 200 {
			_ = resp.Body.Close()
			ready = true
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if !ready {
		t.Fatalf("parent /health never became ready")
	}

	challengeHex := "1111111111111111111111111111111111111111111111111111111111111111"
	reqBody, _ := json.Marshal(map[string]any{
		"feed":         "binance-spot-btcusdt-last",
		"caDate":       "2026-12-03",
		"challenge":    challengeHex,
		"evidenceKind": "raw-nitro-v2",
	})
	resp, err := http.Post("http://"+parentHTTPAddr+"/observe", "application/json", bytes.NewReader(reqBody))
	if err != nil {
		t.Fatalf("POST /observe: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		var failBody map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&failBody)
		t.Fatalf("POST /observe status=%d body=%#v", resp.StatusCode, failBody)
	}

	var failure protocol.ObserveFailure
	if err := json.NewDecoder(resp.Body).Decode(&failure); err != nil || failure.Code != "unsupported_evidence" {
		t.Fatalf("the parent did not reject a raw observation: %#v %v", failure, err)
	}

	// Check the attestation at the internal enclave boundary. The public
	// parent endpoint requires a real ZK release, exercised by nitro test-zk.
	rawPolicy, err := os.ReadFile(filepath.Join(feedsDir, "binance-spot-btcusdt-last.json"))
	if err != nil {
		t.Fatal(err)
	}
	conn, err := net.DialTimeout("tcp", enclaveAddr, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if err := conn.SetDeadline(time.Now().Add(10 * time.Second)); err != nil {
		t.Fatal(err)
	}
	var version [1]byte
	if _, err := io.ReadFull(conn, version[:]); err != nil || version[0] != byte(protocol.ProtocolVersion) {
		t.Fatalf("invalid enclave protocol announcement: %d %v", version[0], err)
	}
	const maxFrameBytes = 2 * 1024 * 1024
	if err := protocol.WriteJSONFrame(conn, protocol.EnclaveJob{
		PolicyJSON: rawPolicy, CaPEM: caPEM, ChallengeHex: challengeHex,
	}, maxFrameBytes); err != nil {
		t.Fatal(err)
	}
	var reply protocol.EnclaveReply
	if err := protocol.ReadJSONFrame(conn, &reply, maxFrameBytes); err != nil || !reply.OK || reply.Success == nil {
		t.Fatalf("enclave job failed: %#v %v", reply.Failure, err)
	}
	obs := *reply.Success
	rawRoot, _ := os.ReadFile(devRootPath)
	rootCert, _, err := protocol.ParseRootCertPEM(rawRoot)
	if err != nil {
		t.Fatal(err)
	}
	challengeBytes, _ := protocol.ParseHex32(challengeHex, "challenge")
	expectedCaHash := protocol.ComputeCaBundleHash(caPEM)

	baseOpts := VerifyOptions{
		Response:       obs,
		RawPolicyJSON:  rawPolicy,
		ExpectedCaHash: expectedCaHash,
		NitroRootCert:  rootCert,
		Challenge:      challengeBytes,
		NowMs:          uint64(time.Now().UnixMilli()), MaxAgeMs: 60_000,
	}
	for i := range baseOpts.ExpectedPCRs {
		baseOpts.ExpectedPCRs[i] = sha512.Sum384([]byte(fmt.Sprintf("nanofetch:dev-pcr%d", i)))
	}

	summary, err := VerifyObservation(baseOpts)
	if err != nil || !summary.Verified || summary.Decoded["lastPrice"] != "9876543210000" {
		t.Fatalf("verification: %#v %v", summary, err)
	}
	for name, change := range map[string]func(*VerifyOptions){
		"payload": func(o *VerifyOptions) {
			o.Response.CanonicalPayload = bytes.Clone(obs.CanonicalPayload)
			o.Response.CanonicalPayload[len(obs.CanonicalPayload)-1] ^= 1
		},
		"attestation": func(o *VerifyOptions) {
			o.Response.AttestationDoc = bytes.Clone(obs.AttestationDoc)
			o.Response.AttestationDoc[len(obs.AttestationDoc)-1] ^= 1
		},
		"policy": func(o *VerifyOptions) {
			o.RawPolicyJSON = bytes.Replace(rawPolicy, []byte("limit=1"), []byte("limit=2"), 1)
		},
		"ca":                    func(o *VerifyOptions) { o.ExpectedCaHash[0] ^= 1 },
		"pcr":                   func(o *VerifyOptions) { o.ExpectedPCRs[0][0] ^= 1 },
		"missing PCRs":          func(o *VerifyOptions) { o.ExpectedPCRs = [3][48]byte{} },
		"challenge":             func(o *VerifyOptions) { o.Challenge[0] ^= 1 },
		"stale":                 func(o *VerifyOptions) { o.NowMs = summary.ObservedAtMs + o.MaxAgeMs + 1 },
		"future":                func(o *VerifyOptions) { o.NowMs = summary.ObservedAtMs - 1 },
		"event":                 func(o *VerifyOptions) { o.NowMs = summary.ObservedAtMs; o.MaxAgeMs = 100 },
		"kind":                  func(o *VerifyOptions) { o.Response.EvidenceKind = "zk" },
		"root":                  func(o *VerifyOptions) { o.NitroRootCert, _, _ = protocol.ParseAWSNitroRoot() },
		"archive CA distrust":   func(o *VerifyOptions) { o.Historical = true; o.CADistrustFromMs = summary.ObservedAtMs },
		"archive CA activation": func(o *VerifyOptions) { o.Historical = true; o.CAActiveFromMs = summary.StartedAtMs + 1 },
		"CA retirement":         func(o *VerifyOptions) { o.NowMs = summary.ObservedAtMs + 1; o.CARetireAtMs = o.NowMs },
	} {
		t.Run(name, func(t *testing.T) {
			opts := baseOpts
			change(&opts)
			if _, err := VerifyObservation(opts); err == nil {
				t.Fatal("accepted observation")
			}
		})
	}
	archive := baseOpts
	archive.NowMs = summary.ObservedAtMs + 100_000_000
	archive.Historical = true
	archive.CARetireAtMs = summary.ObservedAtMs + 1
	if _, err := VerifyObservation(archive); err != nil {
		t.Fatalf("valid archived observation: %v", err)
	}
	for _, tc := range []struct {
		raw    string
		status int
	}{
		{`{"feed":"a","feed":"b"}`, 400}, {`{"Feed":"a"}`, 400}, {`{"feed":"a","params":{}}`, 400},
		{`{"feed":"a","evidenceKind":"unsupported"}`, 400},
		{`{"feed":"a","evidenceKind":"zk-nitro-v3"}`, 503},
	} {
		r, err := http.Post("http://"+parentHTTPAddr+"/observe", "application/json", strings.NewReader(tc.raw))
		if err != nil {
			t.Fatal(err)
		}
		r.Body.Close()
		if r.StatusCode != tc.status {
			t.Errorf("%s: status %d", tc.raw, r.StatusCode)
		}
	}
	r, err := http.Get("http://" + parentHTTPAddr + "/registration")
	if err != nil {
		t.Fatal(err)
	}
	r.Body.Close()
	if r.StatusCode != 404 {
		t.Fatalf("unexpected registration endpoint status: %d", r.StatusCode)
	}
}

// This real NSM document uses indefinite-length CBOR maps. Verify the saved
// result through the production CLI without a network connection or live clock.
func TestArchivedHardwareObservation(t *testing.T) {
	cmd := exec.Command("go", "run", ".", "--historical", "--response", "testdata/nitro-v2.json",
		"--policy", "../../policies/feeds/hyperliquid-perp-btc-mark.json", "--measurements", "../measurements.json",
		"--ca-hash", "e356a5219f234da64b8589947e3a6f1ed9fc0906358c8d354d804bf3c0ff2f12", "--challenge", "39c13fc2ccace33f86ce3d808dc8756cfb34ba032ea368cca32f403d1351308d")
	raw, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("hardware verification: %v: %s", err, raw)
	}
	var result VerifiedSummary
	if err := json.Unmarshal(raw, &result); err != nil {
		t.Fatal(err)
	}
	if !result.Verified || result.ObservedAtMs != 1796434290163 || result.Decoded["markPrice"] != "4407800000000" {
		t.Fatalf("unexpected hardware result: %s", raw)
	}
}
