//go:build linux && nitro

package main

import (
	"fmt"
	"net"

	"github.com/mdlayher/vsock"
	"golang.org/x/sys/unix"
)

func listenProxy(_ string, vsockPort uint32) (net.Listener, error) {
	return vsock.ListenContextID(uint32(unix.VMADDR_CID_ANY), vsockPort, nil)
}

func dialEnclave(_ string, enclaveCID, enclavePort uint32) (net.Conn, error) {
	if enclaveCID <= 3 {
		return nil, fmt.Errorf("enclave CID must be > 3 in nitro mode, got %d", enclaveCID)
	}
	return vsock.Dial(enclaveCID, enclavePort, nil)
}

func parseDevRemap(_ string) map[string]string {
	// Strictly disabled in production `-tags nitro` builds.
	return nil
}
