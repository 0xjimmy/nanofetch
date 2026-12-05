//go:build js && wasm

// Derive the browser verifier's expected fields with the native Nitro policy checks.
package main

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"syscall/js"
	"time"

	"github.com/0xjimmy/nanofetch/packages/circuits/evm"
	"github.com/0xjimmy/nanofetch/packages/circuits/internal/nitro"
	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
	"github.com/0xjimmy/nanofetch/packages/tee/verifier"
)

type trust struct {
	Policy           json.RawMessage `json:"policy"`
	PCRs             []string        `json:"pcrs"`
	CAHash           string          `json:"caHash"`
	Challenge        string          `json:"challenge"`
	MaxAgeMs         uint64          `json:"maxAgeMs"`
	MaxSkewMs        uint64          `json:"maxSkewMs"`
	CAActiveFromMs   uint64          `json:"caActiveFromMs"`
	CARetireAtMs     uint64          `json:"caRetireAtMs"`
	CADistrustFromMs uint64          `json:"caDistrustFromMs"`
}

func statement(raw, config string) ([]byte, error) {
	var evidence protocol.ObserveSuccess
	var t trust
	if len(raw) > protocol.MaxEvidenceJSONBytes || len(config) > 2*protocol.MaxPolicyBytes {
		return nil, fmt.Errorf("oversize browser input")
	}
	if _, err := protocol.DecodeObject([]byte(raw), &evidence); err != nil {
		return nil, err
	}
	if err := json.Unmarshal([]byte(config), &t); err != nil {
		return nil, err
	}
	root, _, err := protocol.ParseAWSNitroRoot()
	if err != nil {
		return nil, err
	}
	pcrs, err := verifier.ParsePCRValues(t.PCRs)
	if err != nil {
		return nil, err
	}
	ca, err := protocol.ParseHex32(t.CAHash, "caHash")
	if err != nil {
		return nil, err
	}
	challenge, err := protocol.ParseHex32(t.Challenge, "challenge")
	if err != nil || challenge == ([32]byte{}) {
		return nil, fmt.Errorf("expected a nonzero challenge")
	}
	summary, err := verifier.VerifyObservation(verifier.VerifyOptions{
		Response:         evidence,
		RawPolicyJSON:    t.Policy,
		ExpectedPCRs:     pcrs,
		NitroRootCert:    root,
		ExpectedCaHash:   ca,
		Challenge:        challenge,
		NowMs:            uint64(time.Now().UnixMilli()),
		MaxAgeMs:         t.MaxAgeMs,
		MaxSkewMs:        t.MaxSkewMs,
		CAActiveFromMs:   t.CAActiveFromMs,
		CARetireAtMs:     t.CARetireAtMs,
		CADistrustFromMs: t.CADistrustFromMs,
	})
	if err != nil {
		return nil, err
	}
	st, err := evm.ExpectedObservation(evidence, root)
	if err != nil {
		return nil, err
	}
	links := make([][]string, len(st.ChainLinks))
	for i, link := range st.ChainLinks {
		links[i] = nitro.Decimal(link.Inputs[:])
	}
	return json.Marshal(map[string]any{
		"summary": summary, "observation": nitro.Decimal(st.ObservationInputs[:]), "links": links,
		"leafBindingHash": hex.EncodeToString(st.LeafBindingHash[:]),
	})
}

func main() {
	js.Global().Set("nanofetchStatement", js.FuncOf(func(_ js.Value, args []js.Value) any {
		if len(args) != 2 {
			return map[string]any{"error": "expected raw evidence and trusted config"}
		}
		data, err := statement(args[0].String(), args[1].String())
		if err != nil {
			return map[string]any{"error": err.Error()}
		}
		return map[string]any{"json": string(data)}
	}))
	select {}
}
