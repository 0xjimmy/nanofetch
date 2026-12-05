//go:build !dev_nsm || nitro

package main

import (
	"crypto/x509"

	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
)

func verificationRoot() (*x509.Certificate, error) {
	root, _, err := protocol.ParseAWSNitroRoot()
	return root, err
}
