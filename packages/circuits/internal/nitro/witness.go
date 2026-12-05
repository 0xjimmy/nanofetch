package nitro

import (
	"encoding/json"
	"fmt"
	"io"
	"math/big"
	"strconv"
	"strings"

	"github.com/0xjimmy/nanofetch/packages/circuits/evm"
	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
	"github.com/fxamacker/cbor/v2"
)

const MessageLimit = 4608

// SignedParts returns the original ES384 signature input after the caller has
// verified the document's headers, signature, and certificate path.
func SignedParts(document []byte) (message, signature []byte, err error) {
	var envelope struct {
		_           struct{} `cbor:",toarray"`
		Protected   []byte
		Unprotected map[int]any
		Payload     []byte
		Signature   []byte
	}
	if err := cbor.Unmarshal(document, &envelope); err != nil {
		return nil, nil, err
	}
	message, err = cbor.Marshal([]any{"Signature1", envelope.Protected, []byte{}, envelope.Payload})
	return message, envelope.Signature, err
}

func WriteWitness(out io.Writer, raw protocol.ObserveSuccess) ([14]*big.Int, error) {
	inputs, err := evm.ExpectedInputs(raw)
	if err != nil {
		return inputs, err
	}
	message, sig, err := SignedParts(raw.AttestationDoc)
	if err != nil {
		return inputs, err
	}
	if len(message) > MessageLimit || len(sig) != 96 {
		return inputs, fmt.Errorf("document exceeds the circuit profile")
	}
	var buf strings.Builder
	fmt.Fprintf(&buf, "length = %d\n", len(message))
	for _, field := range []struct {
		name  string
		value []byte
		size  int
	}{{"signed_message", message, MessageLimit}, {"r", sig[:48], 48}, {"s", sig[48:], 48}} {
		values := make([]string, field.size)
		for i := range values {
			var b byte
			if i < len(field.value) {
				b = field.value[i]
			}
			values[i] = strconv.Itoa(int(b))
		}
		fmt.Fprintf(&buf, "%s = [%s]\n", field.name, strings.Join(values, ","))
	}
	values := Decimal(inputs)
	encoded, err := json.Marshal(values)
	if err != nil {
		return inputs, err
	}
	fmt.Fprintf(&buf, "public_inputs = %s\n", encoded)
	_, err = io.WriteString(out, buf.String())
	return inputs, err
}

func Decimal(values [14]*big.Int) []string {
	out := make([]string, len(values))
	for i, v := range values {
		out[i] = v.String()
	}
	return out
}
