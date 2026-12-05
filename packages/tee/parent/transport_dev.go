//go:build !nitro

package main

import (
	"net"
	"strings"
	"time"

	"github.com/mdlayher/vsock"
	"golang.org/x/sys/unix"
)

func listenProxy(tcpAddr string, vsockPort uint32) (net.Listener, error) {
	if tcpAddr != "" {
		return net.Listen("tcp", tcpAddr)
	}
	return vsock.ListenContextID(uint32(unix.VMADDR_CID_ANY), vsockPort, nil)
}

func dialEnclave(tcpAddr string, enclaveCID, enclavePort uint32) (net.Conn, error) {
	if tcpAddr != "" {
		return net.DialTimeout("tcp", tcpAddr, 5*time.Second)
	}
	return vsock.Dial(enclaveCID, enclavePort, nil)
}

// parseDevRemap parses comma-separated `host:port=127.0.0.1:port` entries ONLY in `!nitro` builds.
func parseDevRemap(spec string) map[string]string {
	if strings.TrimSpace(spec) == "" {
		return nil
	}
	out := make(map[string]string)
	for _, entry := range strings.Split(spec, ",") {
		k, v, ok := strings.Cut(strings.TrimSpace(entry), "=")
		if ok && k != "" && v != "" {
			out[k] = v
		}
	}
	return out
}
