package nitro

import (
	"crypto/x509"
	"encoding/json"
	"fmt"
	"io"
	"math/big"
	"strconv"
	"strings"

	"github.com/0xjimmy/nanofetch/packages/circuits/evm"
	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
	"github.com/0xjimmy/nanofetch/packages/tee/verifier"
)

const (
	SignedMessageLimit = 4591
	CertificateLimit   = 1024
	PayloadLimit       = 384
)

func formatByteArray(data []byte, size int) string {
	values := make([]string, size)
	for i := range values {
		var b byte
		if i < len(data) {
			b = data[i]
		}
		values[i] = strconv.Itoa(int(b))
	}
	return "[" + strings.Join(values, ",") + "]"
}

func Decimal(values []*big.Int) []string {
	out := make([]string, len(values))
	for i, v := range values {
		out[i] = v.String()
	}
	return out
}

// WriteChainLinkWitness writes Prover.toml inputs for one 1-signature nitro_chain link.
func WriteChainLinkWitness(out io.Writer, stmt evm.ChainLinkStatement) error {
	link := stmt.Link
	if len(link.ChildDER) < 256 || len(link.ChildDER) > CertificateLimit {
		return fmt.Errorf("certificate length %d outside [256, %d]", len(link.ChildDER), CertificateLimit)
	}
	var buf strings.Builder
	fmt.Fprintf(&buf, "root_hash = %s\n", formatByteArray(link.Issuer.RootHash[:], 32))
	fmt.Fprintf(&buf, "issuer_key_x = %s\n", formatByteArray(link.Issuer.KeyX[:], 48))
	fmt.Fprintf(&buf, "issuer_key_y = %s\n", formatByteArray(link.Issuer.KeyY[:], 48))
	fmt.Fprintf(&buf, "issuer_name = %s\n", formatByteArray(link.Issuer.Subject[:], 192))
	fmt.Fprintf(&buf, "issuer_valid_from = %d\n", link.Issuer.ValidFromMs)
	fmt.Fprintf(&buf, "issuer_valid_until = %d\n", link.Issuer.ValidUntilMs)
	fmt.Fprintf(&buf, "issuer_max_remaining_cas = %d\n", link.Issuer.MaxRemainingCAs)
	fmt.Fprintf(&buf, "cert_der = %s\n", formatByteArray(link.ChildDER, CertificateLimit))
	fmt.Fprintf(&buf, "cert_len = %d\n", len(link.ChildDER))
	fmt.Fprintf(&buf, "is_leaf = %t\n", link.IsLeaf)
	encoded, err := json.Marshal(Decimal(stmt.Inputs[:]))
	if err != nil {
		return err
	}
	fmt.Fprintf(&buf, "public_inputs = %s\n", encoded)
	_, err = io.WriteString(out, buf.String())
	return err
}

// WriteObservationWitness writes Prover.toml inputs for the 1-sig nitro_observation circuit.
func WriteObservationWitness(out io.Writer, raw protocol.ObserveSuccess, root *x509.Certificate) (*evm.ObservationStatement, error) {
	st, err := evm.ExpectedObservation(raw, root)
	if err != nil {
		return nil, err
	}
	parts, err := verifier.ExtractNitroParts(raw.AttestationDoc)
	if err != nil {
		return nil, err
	}
	if len(parts.SignedMessage) > SignedMessageLimit {
		return nil, fmt.Errorf("signed message length %d exceeds limit %d", len(parts.SignedMessage), SignedMessageLimit)
	}
	if len(raw.CanonicalPayload) > PayloadLimit {
		return nil, fmt.Errorf("canonical payload length %d exceeds limit %d", len(raw.CanonicalPayload), PayloadLimit)
	}
	var buf strings.Builder
	fmt.Fprintf(&buf, "signed_message = %s\n", formatByteArray(parts.SignedMessage, SignedMessageLimit))
	fmt.Fprintf(&buf, "signed_message_len = %d\n", len(parts.SignedMessage))
	fmt.Fprintf(&buf, "r = %s\n", formatByteArray(parts.R[:], 48))
	fmt.Fprintf(&buf, "s = %s\n", formatByteArray(parts.S[:], 48))
	fmt.Fprintf(&buf, "leaf_key_x = %s\n", formatByteArray(parts.LeafX[:], 48))
	fmt.Fprintf(&buf, "leaf_key_y = %s\n", formatByteArray(parts.LeafY[:], 48))
	fmt.Fprintf(&buf, "root_hash = %s\n", formatByteArray(parts.RootHash[:], 32))
	fmt.Fprintf(&buf, "canonical_payload = %s\n", formatByteArray(raw.CanonicalPayload, PayloadLimit))
	fmt.Fprintf(&buf, "payload_len = %d\n", len(raw.CanonicalPayload))
	encoded, err := json.Marshal(Decimal(st.ObservationInputs[:]))
	if err != nil {
		return nil, err
	}
	fmt.Fprintf(&buf, "public_inputs = %s\n", encoded)
	_, err = io.WriteString(out, buf.String())
	return st, err
}
