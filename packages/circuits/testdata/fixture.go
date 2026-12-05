// Print Noir inputs for the archived hardware signature qualification test.
// Run from packages/tee so the fixture uses the same CBOR reader as the verifier.
package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha512"
	"crypto/x509"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"math/big"
	"os"
	"strconv"
	"strings"

	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
	"github.com/fxamacker/cbor/v2"
)

func main() {
	form := flag.String("signature", "recorded", "recorded, equivalent, or invalid")
	flag.Parse()
	if err := writeInputs(*form); err != nil {
		log.Fatal(err)
	}
}

func writeInputs(form string) error {
	raw, err := os.ReadFile("verify/testdata/nitro-v2.json")
	if err != nil {
		return err
	}
	var evidence protocol.ObserveSuccess
	if err := json.Unmarshal(raw, &evidence); err != nil {
		return err
	}
	root, _, err := protocol.ParseAWSNitroRoot()
	if err != nil {
		return err
	}
	if _, err := protocol.VerifyAttestationDoc(evidence.AttestationDoc, root); err != nil {
		return err
	}
	var envelope struct {
		_           struct{} `cbor:",toarray"`
		Protected   []byte
		Unprotected map[int]any
		Payload     []byte
		Signature   []byte
	}
	if err := cbor.Unmarshal(evidence.AttestationDoc, &envelope); err != nil {
		return err
	}
	var body struct {
		Certificate []byte `cbor:"certificate"`
	}
	if err := cbor.Unmarshal(envelope.Payload, &body); err != nil {
		return err
	}
	leaf, err := x509.ParseCertificate(body.Certificate)
	if err != nil {
		return err
	}
	key := leaf.PublicKey.(*ecdsa.PublicKey) // VerifyAttestationDoc checked the key type.
	point, err := key.Bytes()
	if err != nil {
		return err
	}
	message, err := cbor.Marshal([]any{"Signature1", envelope.Protected, []byte{}, envelope.Payload})
	if err != nil {
		return err
	}
	digest := sha512.Sum384(message)
	sig := envelope.Signature
	switch form {
	case "recorded":
	case "equivalent":
		n := elliptic.P384().Params().N
		new(big.Int).Sub(n, new(big.Int).SetBytes(sig[48:])).FillBytes(sig[48:])
	case "invalid":
		sig[0] ^= 1
	default:
		return fmt.Errorf("unknown signature form %q", form)
	}
	for _, field := range []struct {
		name string
		data []byte
	}{
		{"signed_message", message}, {"digest", digest[:]}, {"x", point[1:49]}, {"y", point[49:]}, {"r", sig[:48]}, {"s", sig[48:]},
	} {
		values := make([]string, len(field.data))
		for i, b := range field.data {
			values[i] = strconv.Itoa(int(b))
		}
		fmt.Printf("%s = [%s]\n", field.name, strings.Join(values, ","))
	}
	return nil
}
