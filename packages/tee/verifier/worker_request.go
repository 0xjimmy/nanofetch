package verifier

import (
	"encoding/json"

	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
)

// WorkerRequest travels only on the private socket between the parent and the prover.
type WorkerRequest struct {
	Evidence     protocol.ObserveSuccess `json:"evidence"`
	Policy       json.RawMessage         `json:"policy"`
	CAHash       [32]byte                `json:"caHash"`
	Measurements [3][48]byte             `json:"measurements"`
	Challenge    [32]byte                `json:"challenge"`
	MaxAgeMs     uint64                  `json:"maxAgeMs"`
}
