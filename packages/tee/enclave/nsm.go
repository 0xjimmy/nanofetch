package main

import (
	"bytes"
	"crypto/rand"
	"crypto/x509"

	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
)

type NSMProvider interface {
	Attest(userData []byte, nonce [32]byte) ([]byte, error)
	RootCert() *x509.Certificate
	Close() error
}

// A fresh private nonce ties the time read to this call. The caller's challenge
// has a different purpose and travels inside the observation content.
func attest(nsm NSMProvider, userData []byte) ([]byte, uint64, error) {
	var nonce [32]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return nil, 0, protocol.WrapStageError("enclave", "attestation_unavailable", "cannot generate nonce", err)
	}
	doc, err := nsm.Attest(userData, nonce)
	if err != nil {
		return nil, 0, protocol.WrapStageError("enclave", "attestation_unavailable", "NSM call failed", err)
	}
	att, err := protocol.VerifyAttestationDoc(doc, nsm.RootCert())
	if err != nil {
		return nil, 0, protocol.WrapStageError("enclave", "attestation_unavailable", "invalid NSM document", err)
	}
	if !bytes.Equal(att.Nonce, nonce[:]) || !bytes.Equal(att.UserData, userData) {
		return nil, 0, protocol.NewStageError("enclave", "attestation_mismatch", "NSM returned different nonce or user data")
	}
	return doc, att.TimestampMs, nil
}
