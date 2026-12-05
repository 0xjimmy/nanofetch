package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"time"

	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
)

const maxEnclaveFrameBytes = 2 * 1024 * 1024 // 2 MiB (accommodates ~250 KB curl.se PEM + policy JSON)

func main() {
	vsockPort := flag.Uint("vsock-port", 5000, "vsock port to listen on inside the enclave")
	parentCID := flag.Uint("parent-cid", 3, "parent vsock CID for outbound TCP relay")
	proxyPort := flag.Uint("proxy-port", 5001, "parent vsock port for outbound TCP relay")
	listenTCP := flag.String("listen-tcp", "", "dev-only (!nitro) TCP listen address")
	relayTCP := flag.String("relay-tcp", "", "dev-only (!nitro) parent proxy TCP address")
	devRootOut := flag.String("dev-root-out", "", "dev-only (!nitro) path to write synthetic NSM root PEM")
	showVersion := flag.Bool("version", false, "print version and exit")
	flag.Parse()

	if *showVersion {
		fmt.Printf("nanofetch-enclave v%d\n", protocol.ProtocolVersion)
		return
	}

	nsm, err := openDefaultNSM(*devRootOut)
	if err != nil {
		log.Fatalf("failed opening NSM: %v", err)
	}
	defer nsm.Close()

	ln, err := listenJobs(*listenTCP, uint32(*vsockPort))
	if err != nil {
		log.Fatalf("failed listening on enclave job socket: %v", err)
	}
	defer ln.Close()

	jobs := make(chan struct{}, protocol.MaxJobs)
	relay := RelayConfig{
		TCPAddr:   *relayTCP,
		ParentCID: uint32(*parentCID),
		ProxyPort: uint32(*proxyPort),
	}

	log.Printf("nanofetch-enclave v%d listening (%s)", protocol.ProtocolVersion, ln.Addr().String())
	for {
		conn, err := ln.Accept()
		if err != nil {
			continue
		}
		select {
		case jobs <- struct{}{}:
			go func() {
				defer func() { <-jobs }()
				handleEnclaveConn(conn, nsm, relay)
			}()
		default:
			conn.Close()
		}
	}
}

func handleEnclaveConn(conn net.Conn, nsm NSMProvider, relay RelayConfig) {
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(35 * time.Second))

	// A readiness probe reads the version and closes the connection.
	if _, err := conn.Write([]byte{byte(protocol.ProtocolVersion)}); err != nil {
		return
	}
	var job protocol.EnclaveJob
	if err := protocol.ReadJSONFrame(conn, &job, maxEnclaveFrameBytes); err != nil {
		if errors.Is(err, io.EOF) {
			return
		}
		_ = protocol.WriteJSONFrame(conn, protocol.EnclaveReply{
			OK: false,
			Failure: &protocol.ObserveFailure{
				Stage:   "input",
				Code:    "invalid_job_frame",
				Message: "failed decoding enclave job frame",
			},
		}, maxEnclaveFrameBytes)
		return
	}

	res, err := ExecuteVerifiedFetch(nsm, relay, job)
	if err != nil {
		_ = protocol.WriteJSONFrame(conn, failureReply(err), maxEnclaveFrameBytes)
		return
	}
	_ = protocol.WriteJSONFrame(conn, protocol.EnclaveReply{OK: true, Success: res}, maxEnclaveFrameBytes)
}

func failureReply(err error) protocol.EnclaveReply {
	var se *protocol.StageError
	if errors.As(err, &se) {
		f := &protocol.ObserveFailure{
			Stage:   se.Stage,
			Code:    se.Code,
			Message: se.Stage + " stage failed", // Diagnostic text can contain raw upstream values.
		}
		if se.UpstreamStatus > 0 {
			st := se.UpstreamStatus
			f.UpstreamStatus = &st
		}
		return protocol.EnclaveReply{OK: false, Failure: f}
	}
	return protocol.EnclaveReply{
		OK: false,
		Failure: &protocol.ObserveFailure{
			Stage:   "enclave",
			Code:    "internal_error",
			Message: "enclave execution failed",
		},
	}
}
