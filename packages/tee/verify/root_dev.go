//go:build dev_nsm && !nitro

package main

import (
	"crypto/x509"
	"flag"

	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
)

var devRoot = flag.String("dev-nitro-root", "", "local test NSM root PEM")

func verificationRoot() (*x509.Certificate, error) {
	raw, err := protocol.ReadFileBounded(*devRoot, 4096)
	if err != nil {
		return nil, err
	}
	root, _, err := protocol.ParseRootCertPEM(raw)
	return root, err
}
