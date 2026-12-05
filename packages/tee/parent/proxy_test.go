package main

import (
	"net"
	"net/netip"
	"testing"

	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
)

func TestIsPublicRoutableIP(t *testing.T) {
	blocked := []string{
		"127.0.0.1",
		"::1",
		"::ffff:127.0.0.1",
		"10.0.0.1",
		"172.16.0.1",
		"192.168.1.1",
		"169.254.169.254", // AWS IMDS
		"100.64.0.1",      // CGNAT
		"0.0.0.0",
		"0.1.2.3",
		"255.255.255.255",
		"fe80::1",
		"fc00::1",
	}
	for _, s := range blocked {
		ip := netip.MustParseAddr(s)
		if IsPublicRoutableIP(ip) {
			t.Fatalf("expected %s to be blocked", s)
		}
	}

	allowed := []string{
		"1.1.1.1",
		"8.8.8.8",
		"2606:4700:4700::1111",
	}
	for _, s := range allowed {
		ip := netip.MustParseAddr(s)
		if !IsPublicRoutableIP(ip) {
			t.Fatalf("expected %s to be allowed", s)
		}
	}
}

func TestProxyBlocksLoopbackWithoutRemap(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer ln.Close()
	go func() { _ = ServeOutboundProxy(ln, nil) }()

	conn, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatalf("dial proxy: %v", err)
	}
	defer conn.Close()

	if err := protocol.WriteJSONFrame(conn, protocol.ProxyConnectRequest{
		Host: "localhost",
		Port: 443,
	}, 1024); err != nil {
		t.Fatalf("write target: %v", err)
	}
	buf := make([]byte, 16)
	n, _ := conn.Read(buf)
	if n != 0 {
		t.Fatalf("expected proxy to immediately close loopback tunnel, read %d bytes", n)
	}
}
