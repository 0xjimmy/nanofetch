//go:build !nitro

package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha512"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"fmt"
	"math/big"
	"net"
	"os"
	"time"

	"github.com/fxamacker/cbor/v2"
	"github.com/mdlayher/vsock"
	"golang.org/x/sys/unix"
)

// devNSM provides a local P-384 COSE_Sign1 NSM authority ONLY for `!nitro` local builds/tests.
// Production EIF builds compile with `-tags nitro`, completely excluding this file.
// It emits a 4-link (5-certificate) P-384 chain matching AWS Nitro's ZK circuit profile.
type devNSM struct {
	rootCert *x509.Certificate
	caBundle [][]byte
	leafPriv *ecdsa.PrivateKey
	leafDER  []byte
	pcr0     [48]byte
	pcr1     [48]byte
	pcr2     [48]byte
	nowFn    func() time.Time
}

func openDefaultNSM(writeRootPEMPath string) (NSMProvider, error) {
	now := time.Now().UTC()
	issueCA := func(serial int64, cn string, parent *x509.Certificate, parentKey *ecdsa.PrivateKey, maxPathLen int) (*x509.Certificate, *ecdsa.PrivateKey, []byte, error) {
		priv, err := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
		if err != nil {
			return nil, nil, nil, err
		}
		tmpl := &x509.Certificate{
			SerialNumber:          big.NewInt(serial),
			Subject:               pkix.Name{CommonName: cn},
			NotBefore:             now.Add(-24 * time.Hour),
			NotAfter:              now.Add(365 * 24 * time.Hour),
			KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature,
			BasicConstraintsValid: true,
			IsCA:                  true,
			MaxPathLen:            maxPathLen,
			MaxPathLenZero:        maxPathLen == 0,
		}
		signer := parent
		signerKey := parentKey
		if signer == nil {
			signer = tmpl
			signerKey = priv
		}
		der, err := x509.CreateCertificate(rand.Reader, tmpl, signer, &priv.PublicKey, signerKey)
		if err != nil {
			return nil, nil, nil, err
		}
		cert, err := x509.ParseCertificate(der)
		if err != nil {
			return nil, nil, nil, err
		}
		return cert, priv, der, nil
	}

	rootCert, rootPriv, rootDER, err := issueCA(1, "nanofetch-dev-nsm-root", nil, nil, 3)
	if err != nil {
		return nil, err
	}
	int1Cert, int1Priv, int1DER, err := issueCA(2, "nanofetch-dev-nsm-regional", rootCert, rootPriv, 2)
	if err != nil {
		return nil, err
	}
	int2Cert, int2Priv, int2DER, err := issueCA(3, "nanofetch-dev-nsm-zonal", int1Cert, int1Priv, 1)
	if err != nil {
		return nil, err
	}
	int3Cert, int3Priv, int3DER, err := issueCA(4, "nanofetch-dev-nsm-instance", int2Cert, int2Priv, 0)
	if err != nil {
		return nil, err
	}

	leafPriv, err := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	if err != nil {
		return nil, err
	}
	leafTmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(5),
		Subject:               pkix.Name{CommonName: "nanofetch-dev-nsm-leaf"},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.Add(3 * time.Hour),
		KeyUsage:              x509.KeyUsageDigitalSignature,
		BasicConstraintsValid: true,
	}
	leafDER, err := x509.CreateCertificate(rand.Reader, leafTmpl, int3Cert, &leafPriv.PublicKey, int3Priv)
	if err != nil {
		return nil, err
	}

	if writeRootPEMPath != "" {
		pemBytes := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: rootDER})
		if err := os.WriteFile(writeRootPEMPath, pemBytes, 0o644); err != nil {
			return nil, fmt.Errorf("write dev NSM root PEM: %w", err)
		}
	}

	var pcr0, pcr1, pcr2 [48]byte
	pcr0 = sha512.Sum384([]byte("nanofetch:dev-pcr0"))
	pcr1 = sha512.Sum384([]byte("nanofetch:dev-pcr1"))
	pcr2 = sha512.Sum384([]byte("nanofetch:dev-pcr2"))

	return &devNSM{
		rootCert: rootCert,
		caBundle: [][]byte{rootDER, int1DER, int2DER, int3DER},
		leafPriv: leafPriv,
		leafDER:  leafDER,
		pcr0:     pcr0,
		pcr1:     pcr1,
		pcr2:     pcr2,
		nowFn:    time.Now,
	}, nil
}

func (d *devNSM) RootCert() *x509.Certificate { return d.rootCert }
func (d *devNSM) Close() error                { return nil }

func (d *devNSM) Attest(userData []byte, nonce [32]byte) ([]byte, error) {
	tsMs := uint64(d.nowFn().UnixMilli())
	payloadMap := map[string]any{
		"module_id": "dev-local-enclave",
		"digest":    "SHA384",
		"timestamp": tsMs,
		"pcrs": map[uint64][]byte{
			0: d.pcr0[:],
			1: d.pcr1[:],
			2: d.pcr2[:],
		},
		"certificate": d.leafDER,
		"cabundle":    d.caBundle,
		"nonce":       nonce[:],
	}
	if len(userData) > 0 {
		payloadMap["user_data"] = userData
	}

	protBytes, err := cbor.Marshal(map[int]int{1: -35})
	if err != nil {
		return nil, err
	}
	payloadBytes, err := cbor.Marshal(payloadMap)
	if err != nil {
		return nil, err
	}
	sigStructBytes, err := cbor.Marshal([]any{"Signature1", protBytes, []byte{}, payloadBytes})
	if err != nil {
		return nil, err
	}
	digest := sha512.Sum384(sigStructBytes)
	r, s, err := ecdsa.Sign(rand.Reader, d.leafPriv, digest[:])
	if err != nil {
		return nil, err
	}
	sig96 := make([]byte, 96)
	r.FillBytes(sig96[0:48])
	s.FillBytes(sig96[48:96])

	doc, err := cbor.Marshal(cbor.Tag{Number: 18, Content: []any{protBytes, map[any]any{}, payloadBytes, sig96}})
	if err != nil {
		return nil, err
	}
	return doc, nil
}

func listenJobs(tcpAddr string, vsockPort uint32) (net.Listener, error) {
	if tcpAddr != "" {
		return net.Listen("tcp", tcpAddr)
	}
	return vsock.ListenContextID(uint32(unix.VMADDR_CID_ANY), vsockPort, nil)
}

func dialParentProxy(tcpAddr string, parentCID, proxyPort uint32) (net.Conn, error) {
	if tcpAddr != "" {
		return net.DialTimeout("tcp", tcpAddr, 5*time.Second)
	}
	return vsock.Dial(parentCID, proxyPort, nil)
}
