//go:build !nitro

package main

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
)

func makeTestPKI(t *testing.T, dnsName string, notBefore, notAfter time.Time) (caPEM []byte, tlsCert tls.Certificate) {
	t.Helper()
	caPriv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	caTmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "Test HTTPS Root CA"},
		NotBefore:             notBefore.Add(-time.Hour),
		NotAfter:              notAfter.Add(24 * time.Hour),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature,
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	caDER, err := x509.CreateCertificate(rand.Reader, caTmpl, caTmpl, &caPriv.PublicKey, caPriv)
	if err != nil {
		t.Fatal(err)
	}
	caCert, _ := x509.ParseCertificate(caDER)
	caPEM = pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER})

	srvPriv, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	srvTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(2),
		Subject:      pkix.Name{CommonName: dnsName},
		DNSNames:     []string{dnsName},
		NotBefore:    notBefore,
		NotAfter:     notAfter,
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	srvDER, err := x509.CreateCertificate(rand.Reader, srvTmpl, caCert, &srvPriv.PublicKey, caPriv)
	if err != nil {
		t.Fatal(err)
	}
	srvPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srvDER})
	privDER, _ := x509.MarshalECPrivateKey(srvPriv)
	privPEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: privDER})
	pair, err := tls.X509KeyPair(srvPEM, privPEM)
	if err != nil {
		t.Fatal(err)
	}
	return caPEM, pair
}

// startRawTLSRelay starts a minimal relay that consumes ProxyConnectRequest and forwards raw TLS bytes to targetTLSAddr.
func startRawTLSRelay(t *testing.T, targetTLSAddr string) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(ec net.Conn) {
				defer ec.Close()
				var req protocol.ProxyConnectRequest
				if err := protocol.ReadJSONFrame(ec, &req, 1024); err != nil {
					return
				}
				up, err := net.Dial("tcp", targetTLSAddr)
				if err != nil {
					return
				}
				defer up.Close()
				done := make(chan struct{})
				go func() {
					_, _ = io.Copy(up, ec)
					if tc, ok := up.(*net.TCPConn); ok {
						_ = tc.CloseWrite()
					}
					close(done)
				}()
				_, _ = io.Copy(ec, up)
				if tc, ok := ec.(*net.TCPConn); ok {
					_ = tc.CloseWrite()
				}
				<-done
			}(c)
		}
	}()
	return ln.Addr().String()
}

func startRawTLSServer(t *testing.T, pair tls.Certificate, responder func(conn net.Conn), curves ...tls.CurveID) string {
	t.Helper()
	tlsCfg := &tls.Config{
		Certificates:     []tls.Certificate{pair},
		CurvePreferences: curves,
		MinVersion:       tls.VersionTLS13,
	}
	ln, err := tls.Listen("tcp", "127.0.0.1:0", tlsCfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				// Drain request headers before writing canned HTTP/1.1 wire bytes.
				buf := make([]byte, 4096)
				_, _ = conn.Read(buf)
				responder(conn)
			}(c)
		}
	}()
	return ln.Addr().String()
}

func TestFramingParityRotationAndNegativeStages(t *testing.T) {
	fixedNow := time.Now().UTC().Truncate(time.Millisecond)
	nsmIface, err := openDefaultNSM("")
	if err != nil {
		t.Fatal(err)
	}
	dev := nsmIface.(*devNSM)
	dev.nowFn = func() time.Time { return fixedNow }

	policyBytes, err := os.ReadFile(filepath.Join("..", "..", "policies", "feeds", "binance-spot-btcusdt-last.json"))
	if err != nil {
		t.Fatal(err)
	}

	caPEM1, srvCert := makeTestPKI(t, "api.binance.com", fixedNow.Add(-time.Hour), fixedNow.Add(time.Hour))
	caPEM2, _ := makeTestPKI(t, "api.binance.com", fixedNow.Add(-time.Hour), fixedNow.Add(time.Hour))

	tradeBody := fmt.Sprintf(`[{"id":1,"price":"4.00000100","time":%d}]`, fixedNow.UnixMilli()-1000)

	// 1. Content-Length vs Chunked framing must produce identical canonicalPayload bytes under fixed clock.
	clSrv := startRawTLSServer(t, srvCert, func(c net.Conn) {
		fmt.Fprintf(c, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: %d\r\n\r\n%s", len(tradeBody), tradeBody)
	})
	chunkSrv := startRawTLSServer(t, srvCert, func(c net.Conn) {
		part1 := tradeBody[:12]
		part2 := tradeBody[12:]
		fmt.Fprintf(c, "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n%x\r\n%s\r\n%x\r\n%s\r\n0\r\n\r\n",
			len(part1), part1, len(part2), part2)
	})

	job := protocol.EnclaveJob{
		PolicyJSON: policyBytes,
		CaPEM:      caPEM1,
	}

	resCL, err := ExecuteVerifiedFetch(dev, RelayConfig{TCPAddr: startRawTLSRelay(t, clSrv)}, job)
	if err != nil {
		t.Fatalf("Content-Length fetch failed: %v", err)
	}
	resChunk, err := ExecuteVerifiedFetch(dev, RelayConfig{TCPAddr: startRawTLSRelay(t, chunkSrv)}, job)
	if err != nil {
		t.Fatalf("Chunked fetch failed: %v", err)
	}
	if !bytes.Equal(resCL.CanonicalPayload, resChunk.CanonicalPayload) {
		t.Fatalf("Content-Length and chunked payloads differed:\nCL=%s\nCH=%s", resCL.CanonicalPayload, resChunk.CanonicalPayload)
	}

	// Each result binds the CA used for its handshake.
	otherCA, otherSrvCert := makeTestPKI(t, "api.binance.com", fixedNow.Add(-time.Hour), fixedNow.Add(time.Hour))
	otherSrv := startRawTLSServer(t, otherSrvCert, func(c net.Conn) {
		fmt.Fprintf(c, "HTTP/1.1 200 OK\r\nContent-Length: %d\r\n\r\n%s", len(tradeBody), tradeBody)
	})
	jobRotated := job
	jobRotated.CaPEM = otherCA
	resRot, err := ExecuteVerifiedFetch(dev, RelayConfig{TCPAddr: startRawTLSRelay(t, otherSrv)}, jobRotated)
	if err != nil {
		t.Fatalf("Rotated CA fetch failed: %v", err)
	}
	policy, _, err := protocol.LoadAndHashPolicy(policyBytes)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		result *protocol.ObserveSuccess
		ca     []byte
	}{{resCL, caPEM1}, {resRot, otherCA}} {
		att, err := protocol.VerifyAttestationDoc(tc.result.AttestationDoc, dev.RootCert())
		if err != nil {
			t.Fatal(err)
		}
		digest := protocol.ObservationDigest(tc.result.CanonicalPayload)
		h, _, err := protocol.DecodeCanonicalPayload(tc.result.CanonicalPayload, policy.Output)
		if err != nil || !bytes.Equal(att.UserData, digest[:]) || att.PCRs[0] != dev.pcr0 || h.CaBundleHash != protocol.ComputeCaBundleHash(tc.ca) {
			t.Fatalf("incorrect signed binding: %v", err)
		}
	}

	assertStage := func(name string, gotErr error, wantStage, wantCode string) {
		t.Helper()
		if gotErr == nil {
			t.Fatalf("%s: expected %s/%s error, got nil", name, wantStage, wantCode)
		}
		var se *protocol.StageError
		if !errors.As(gotErr, &se) {
			t.Fatalf("%s: expected StageError, got %v", name, gotErr)
		}
		if se.Stage != wantStage || se.Code != wantCode {
			t.Fatalf("%s: got %s/%s (%s), want %s/%s", name, se.Stage, se.Code, se.Message, wantStage, wantCode)
		}
	}

	hybrid := job
	hybrid.PolicyJSON = bytes.Replace(job.PolicyJSON, []byte(`"method":`), []byte(`"tlsGroup":"X25519MLKEM768","method":`), 1)
	if _, err := ExecuteVerifiedFetch(dev, RelayConfig{TCPAddr: startRawTLSRelay(t, clSrv)}, hybrid); err != nil {
		t.Fatalf("required hybrid TLS: %v", err)
	}
	classical := startRawTLSServer(t, srvCert, func(c net.Conn) {}, tls.X25519)
	if _, err := ExecuteVerifiedFetch(dev, RelayConfig{TCPAddr: startRawTLSRelay(t, classical)}, hybrid); err == nil {
		t.Fatal("accepted a different TLS group")
	}
	// Untrusted chain (server uses srvCert signed by caPEM1, enclave pins caPEM2)
	badCAJob := job
	badCAJob.CaPEM = caPEM2
	_, err = ExecuteVerifiedFetch(dev, RelayConfig{TCPAddr: startRawTLSRelay(t, clSrv)}, badCAJob)
	assertStage("untrusted_chain", err, "tls", "untrusted_chain")

	// Hostname mismatch
	wrongCA, wrongCert2 := makeTestPKI(t, "evil.example.com", fixedNow.Add(-time.Hour), fixedNow.Add(time.Hour))
	wrongHostSrv2 := startRawTLSServer(t, wrongCert2, func(c net.Conn) {})
	wrongHostJob := job
	wrongHostJob.CaPEM = wrongCA
	_, err = ExecuteVerifiedFetch(dev, RelayConfig{TCPAddr: startRawTLSRelay(t, wrongHostSrv2)}, wrongHostJob)
	assertStage("hostname_mismatch", err, "tls", "hostname_mismatch")

	// HTTP 503 status preservation
	srv503 := startRawTLSServer(t, srvCert, func(c net.Conn) {
		_, _ = c.Write([]byte("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n"))
	})
	_, err = ExecuteVerifiedFetch(dev, RelayConfig{TCPAddr: startRawTLSRelay(t, srv503)}, job)
	assertStage("upstream_503", err, "http", "upstream_status")
	if err.(*protocol.StageError).UpstreamStatus != 503 {
		t.Fatalf("expected UpstreamStatus 503")
	}

	// Dual Content-Length + Transfer-Encoding rejected
	srvDual := startRawTLSServer(t, srvCert, func(c net.Conn) {
		_, _ = c.Write([]byte("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\n\r\n"))
	})
	_, err = ExecuteVerifiedFetch(dev, RelayConfig{TCPAddr: startRawTLSRelay(t, srvDual)}, job)
	assertStage("dual_framing", err, "http", "invalid_framing")

	// Gzip compression rejected
	srvGzip := startRawTLSServer(t, srvCert, func(c net.Conn) {
		_, _ = c.Write([]byte("HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: 2\r\n\r\n{}"))
	})
	_, err = ExecuteVerifiedFetch(dev, RelayConfig{TCPAddr: startRawTLSRelay(t, srvGzip)}, job)
	assertStage("gzip_rejected", err, "http", "invalid_framing")

	// Stale event timestamp rejected
	staleBody := fmt.Sprintf(`[{"id":1,"price":"4.00000100","time":%d}]`, fixedNow.UnixMilli()-120_000)
	srvStale := startRawTLSServer(t, srvCert, func(c net.Conn) {
		fmt.Fprintf(c, "HTTP/1.1 200 OK\r\nContent-Length: %d\r\n\r\n%s", len(staleBody), staleBody)
	})
	_, err = ExecuteVerifiedFetch(dev, RelayConfig{TCPAddr: startRawTLSRelay(t, srvStale)}, job)
	assertStage("stale_source", err, "time", "stale_source")
}

type changedNSM struct {
	NSMProvider
	change func([]byte, [32]byte) ([]byte, [32]byte)
}

func (n changedNSM) Attest(data []byte, nonce [32]byte) ([]byte, error) {
	return n.NSMProvider.Attest(n.change(data, nonce))
}

func TestFreshNSMInputs(t *testing.T) {
	n, err := openDefaultNSM("")
	if err != nil {
		t.Fatal(err)
	}
	for _, change := range []func([]byte, [32]byte) ([]byte, [32]byte){
		func(data []byte, nonce [32]byte) ([]byte, [32]byte) { nonce[0] ^= 1; return data, nonce },
		func(data []byte, nonce [32]byte) ([]byte, [32]byte) { return []byte("different observation"), nonce },
	} {
		doc, _, err := attest(changedNSM{n, change}, []byte("observation"))
		if err == nil || doc != nil {
			t.Fatal("accepted an NSM response for different inputs")
		}
	}
}

func TestStrictHTTPFraming(t *testing.T) {
	for _, raw := range []string{
		"HTTP/1.10 200 OK\r\nContent-Length: 2\r\n\r\n{}",
		"HTTP/1.1 200 OK\nContent-Length: 2\n\n{}",
		"HTTP/1.1 200 OK\r\nContent-Length : 2\r\n\r\n{}",
		"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nContent-Length: 2\r\n\r\n{}",
		"HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\n{}",
		"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0\r\nContent-Length: 0\r\n\r\n",
		"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0\r\nX-Large: " + strings.Repeat("x", 2048) + "\r\n\r\n",
	} {
		if _, err := readStrictHTTP200(strings.NewReader(raw), 256, 32); err == nil {
			t.Fatal("accepted malformed HTTP response")
		}
	}
}
