//go:build linux && nitro

package main

import (
	"crypto/x509"
	"fmt"
	"net"
	"runtime"
	"unsafe"

	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
	"github.com/fxamacker/cbor/v2"
	"github.com/mdlayher/vsock"
	"golang.org/x/sys/unix"
)

const (
	nsmDevPath      = "/dev/nsm"
	nsmReqMaxSize   = 0x1000
	nsmRespMaxSize  = 0x3000
	nsmIoctlMessage = 0xC0200A00 // _IOWR(0x0A, 0, sizeof(nsmMessage)=32)
)

type nsmMessage struct {
	req unix.Iovec
	res unix.Iovec
}

type nsmAttestResponse struct {
	Attestation *struct {
		Document []byte `cbor:"document"`
	} `cbor:"Attestation,omitempty"`
	Error string `cbor:"Error,omitempty"`
}

type hardwareNSM struct {
	fd   int
	root *x509.Certificate
}

func openDefaultNSM(_ string) (NSMProvider, error) {
	root, _, err := protocol.ParseAWSNitroRoot()
	if err != nil {
		return nil, err
	}
	fd, err := unix.Open(nsmDevPath, unix.O_RDWR|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, fmt.Errorf("open %s: %w", nsmDevPath, err)
	}
	return &hardwareNSM{fd: fd, root: root}, nil
}

func (h *hardwareNSM) RootCert() *x509.Certificate { return h.root }

func (h *hardwareNSM) Close() error {
	if h.fd >= 0 {
		err := unix.Close(h.fd)
		h.fd = -1
		return err
	}
	return nil
}

func (h *hardwareNSM) Attest(userData []byte, nonce [32]byte) ([]byte, error) {
	inner := map[string]any{
		"user_data":  nil,
		"nonce":      nonce[:],
		"public_key": nil,
	}
	if len(userData) > 0 {
		inner["user_data"] = userData
	}
	reqBytes, err := cbor.Marshal(map[string]any{"Attestation": inner})
	if err != nil || len(reqBytes) > nsmReqMaxSize {
		return nil, protocol.WrapStageError("enclave", "attestation_unavailable", "failed encoding NSM request", err)
	}

	resBuf := make([]byte, nsmRespMaxSize)
	var msg nsmMessage
	msg.req.Base = &reqBytes[0]
	msg.req.SetLen(len(reqBytes))
	msg.res.Base = &resBuf[0]
	msg.res.SetLen(len(resBuf))

	_, _, errno := unix.Syscall(
		unix.SYS_IOCTL,
		uintptr(h.fd),
		uintptr(nsmIoctlMessage),
		uintptr(unsafe.Pointer(&msg)),
	)
	runtime.KeepAlive(reqBytes)
	runtime.KeepAlive(resBuf)
	runtime.KeepAlive(&msg)

	if errno != 0 {
		return nil, protocol.WrapStageError("enclave", "attestation_unavailable", "NSM ioctl failed", errno)
	}
	if int(msg.res.Len) == 0 || int(msg.res.Len) > len(resBuf) {
		return nil, protocol.NewStageError("enclave", "attestation_unavailable", "invalid NSM response length")
	}

	var parsed nsmAttestResponse
	if err := cbor.Unmarshal(resBuf[:msg.res.Len], &parsed); err != nil {
		return nil, protocol.WrapStageError("enclave", "attestation_unavailable", "invalid NSM CBOR response", err)
	}
	if parsed.Error != "" || parsed.Attestation == nil || len(parsed.Attestation.Document) == 0 {
		return nil, protocol.NewStageError("enclave", "attestation_unavailable", fmt.Sprintf("NSM returned error %q", parsed.Error))
	}

	return parsed.Attestation.Document, nil
}

func listenJobs(_ string, vsockPort uint32) (net.Listener, error) {
	return vsock.ListenContextID(uint32(unix.VMADDR_CID_ANY), vsockPort, nil)
}

func dialParentProxy(_ string, parentCID, proxyPort uint32) (net.Conn, error) {
	return vsock.Dial(parentCID, proxyPort, nil)
}
