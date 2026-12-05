package main

import (
	"context"
	"fmt"
	"io"
	"log"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"

	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
)

const (
	maxActiveTunnels = 32
	proxyTimeout     = (protocol.MaxTimeoutMs + 1000) * time.Millisecond
)

var (
	cgnatPrefix = netip.MustParsePrefix("100.64.0.0/10")
	thisNetwork = netip.MustParsePrefix("0.0.0.0/8")
	reservedV4  = netip.MustParsePrefix("240.0.0.0/4")
)

type halfCloser interface {
	CloseWrite() error
}

// IsPublicRoutableIP rejects loopback, RFC1918/RFC4193 private, link-local, AWS IMDS (169.254.0.0/16),
// CGNAT (100.64.0.0/10), multicast, and unspecified addresses.
func IsPublicRoutableIP(addr netip.Addr) bool {
	ip := addr.Unmap()
	if !ip.IsGlobalUnicast() || ip.IsPrivate() {
		return false
	}
	if ip.Is4() && (cgnatPrefix.Contains(ip) || thisNetwork.Contains(ip) || reservedV4.Contains(ip)) {
		return false
	}
	return true
}

func ServeOutboundProxy(ln net.Listener, remap map[string]string) error {
	var active atomic.Int32
	for {
		conn, err := ln.Accept()
		if err != nil {
			return err
		}
		if active.Add(1) > maxActiveTunnels {
			active.Add(-1)
			_ = conn.Close()
			continue
		}
		go func(enclaveConn net.Conn) {
			defer active.Add(-1)
			defer enclaveConn.Close()
			if err := handleProxyTunnel(enclaveConn, remap); err != nil {
				log.Printf("proxy tunnel closed: %v", err)
			}
		}(conn)
	}
}

func handleProxyTunnel(enclaveConn net.Conn, remap map[string]string) error {
	_ = enclaveConn.SetDeadline(time.Now().Add(proxyTimeout))

	var req protocol.ProxyConnectRequest
	if err := protocol.ReadJSONFrame(enclaveConn, &req, 1024); err != nil {
		return fmt.Errorf("read proxy target: %w", err)
	}
	if req.Host == "" || req.Port == 0 {
		return fmt.Errorf("empty host or zero port")
	}

	dialAddr := ""
	key := fmt.Sprintf("%s:%d", req.Host, req.Port)
	if mapped, ok := remap[key]; ok && mapped != "" {
		dialAddr = mapped
	} else {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", req.Host)
		if err != nil || len(ips) == 0 {
			return fmt.Errorf("DNS lookup failed for %q", req.Host)
		}
		// Reject the hostname if ANY resolved address is private/loopback/IMDS (prevents DNS rebinding tricks),
		// and dial the exact first validated IPv4 (or IPv6) address directly.
		var chosen netip.Addr
		for _, rawIP := range ips {
			ip := rawIP.Unmap()
			if !IsPublicRoutableIP(ip) {
				return fmt.Errorf("blocked non-public destination IP %s for host %q", ip.String(), req.Host)
			}
			if !chosen.IsValid() || (chosen.Is6() && ip.Is4()) {
				chosen = ip
			}
		}
		if !chosen.IsValid() {
			return fmt.Errorf("no routable public IP for %q", req.Host)
		}
		dialAddr = netip.AddrPortFrom(chosen, req.Port).String()
	}

	upstream, err := net.DialTimeout("tcp", dialAddr, 8*time.Second)
	if err != nil {
		return fmt.Errorf("dial upstream %s: %w", dialAddr, err)
	}
	defer upstream.Close()
	_ = upstream.SetDeadline(time.Now().Add(proxyTimeout))

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		_, _ = io.Copy(upstream, enclaveConn)
		if hc, ok := upstream.(halfCloser); ok {
			_ = hc.CloseWrite()
		}
	}()

	_, _ = io.Copy(enclaveConn, upstream)
	if hc, ok := enclaveConn.(halfCloser); ok {
		_ = hc.CloseWrite()
	}
	wg.Wait()
	return nil
}
