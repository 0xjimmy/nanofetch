package evm

import (
	"bytes"
	"fmt"
	"math/big"

	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
)

// ExpectedInputs derives the observation circuit's public statement from raw
// Nitro evidence at the signed time. The caller also checks policy, freshness,
// challenge, and expected measurements.
func ExpectedInputs(evidence protocol.ObserveSuccess) ([14]*big.Int, error) {
	var inputs [14]*big.Int
	if evidence.EvidenceKind != protocol.EvidenceKind {
		return inputs, fmt.Errorf("expected raw Nitro v2 evidence")
	}
	root, _, err := protocol.ParseAWSNitroRoot()
	if err != nil {
		return inputs, err
	}
	att, err := protocol.VerifyAttestationDoc(evidence.AttestationDoc, root)
	if err != nil {
		return inputs, err
	}
	digest := protocol.ObservationDigest(evidence.CanonicalPayload)
	if !bytes.Equal(digest[:], att.UserData) {
		return inputs, fmt.Errorf("payload digest differs from signed user_data")
	}
	if att.ValidFrom.UnixMilli() < 0 || att.ValidUntil.UnixMilli() < 0 {
		return inputs, fmt.Errorf("certificate validity predates the Unix epoch")
	}
	i := 0
	for _, field := range [][]byte{digest[:], att.PCRs[0][:], att.PCRs[1][:], att.PCRs[2][:]} {
		for pos := 0; pos < len(field); pos += 16 {
			inputs[i] = new(big.Int).SetBytes(field[pos : pos+16])
			i++
		}
	}
	inputs[11] = new(big.Int).SetUint64(att.TimestampMs)
	inputs[12] = big.NewInt(att.ValidFrom.UnixMilli())
	inputs[13] = big.NewInt(att.ValidUntil.UnixMilli())
	return inputs, nil
}
