package relation

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"os"
	"testing"

	"github.com/0xjimmy/nanofetch/packages/circuits/nitro"
	"github.com/0xjimmy/nanofetch/packages/circuits/statement"
	"github.com/consensys/gnark-crypto/ecc"
	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/std/math/uints"
	"github.com/consensys/gnark/test"
)

func hardware(t *testing.T) *nitro.Attestation {
	t.Helper()
	raw, err := os.ReadFile("../witness/testdata/sydney.json")
	if err != nil {
		t.Fatal(err)
	}
	var doc struct{ AttestationDoc []byte }
	if err = json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	att, err := nitro.Verify(doc.AttestationDoc)
	if err != nil {
		t.Fatal(err)
	}
	return att
}

func paddedMessage(raw []byte) [MaxMessage]uints.U8 {
	var msg [MaxMessage]byte
	copy(msg[:], raw)
	return [MaxMessage]uints.U8(uints.NewU8Array(msg[:]))
}

// The beta hardware signed an observation. Test all five signatures separately
// from the session key binding, which requires new hardware evidence.
type hardwareCircuit struct {
	Message   [MaxMessage]uints.U8
	Signature [96]uints.U8
}

func (w *hardwareCircuit) Define(api frontend.API) error {
	c := Circuit{Message: w.Message, Signature: w.Signature}
	_, err := c.verifyNitro(api)
	return err
}

func TestNitroSignatures(t *testing.T) {
	if testing.Short() {
		t.Skip("full SHA-384 and P-384 checks")
	}
	att := hardware(t)
	w := hardwareCircuit{paddedMessage(att.Message), [96]uints.U8(uints.NewU8Array(att.Signature[:]))}
	if err := test.IsSolved(&hardwareCircuit{}, &w, ecc.BLS12_381.ScalarField()); err != nil {
		t.Fatal(err)
	}
	w.Signature[0] = uints.NewU8(att.Signature[0] ^ 1)
	if err := test.IsSolved(&hardwareCircuit{}, &w, ecc.BLS12_381.ScalarField()); err == nil {
		t.Fatal("accepted modified signature")
	}
}

// Exercise the production CBOR parser and binding with synthetic boot data.
type bindingCircuit struct {
	High, Low, TTL v
	Tag, CA, Key   [32]uints.U8
	Message        [MaxMessage]uints.U8
}

func (w *bindingCircuit) Define(api frontend.API) error {
	root, hash, err := nitro.Root()
	if err != nil {
		return err
	}
	r := newReader(api, w.Message[:])
	att, _, _, _ := r.readMessage(byteVars(w.Message[:]), root.Raw)
	att.rootHash = literal(hash[:])
	c := Circuit{High: w.High, Low: w.Low, ReleaseTag: w.Tag, CaHash: w.CA, KeyHash: w.Key, TTLSeconds: w.TTL}
	c.register(api, att)
	return nil
}

func TestRegistration(t *testing.T) {
	att := hardware(t)
	tag, ca, key := [32]byte{1}, [32]byte{2}, [32]byte{3}
	const ttl = 86400
	boot := statement.Boot(tag, ca, key, ttl)
	deployment := statement.Deployment(tag, att.RootHash, att.PCRs, ca)
	limbs := statement.Limbs(statement.SessionID(deployment, key, att.TimestampMs, att.TimestampMs+ttl*1000))
	msg := bytes.Replace(att.Message, att.UserData[:], boot[:], 1)
	w := bindingCircuit{High: limbs[0], Low: limbs[1], TTL: ttl,
		Tag:     [32]uints.U8(uints.NewU8Array(tag[:])),
		CA:      [32]uints.U8(uints.NewU8Array(ca[:])),
		Key:     [32]uints.U8(uints.NewU8Array(key[:])),
		Message: paddedMessage(msg)}
	solve := func(w *bindingCircuit) error { return test.IsSolved(&bindingCircuit{}, w, ecc.BLS12_381.ScalarField()) }
	if err := solve(&w); err != nil {
		t.Fatal(err)
	}
	pcr := bytes.Index(msg, []byte{0xb0, 0, 0x58, 48}) + 4
	ts := bytes.Index(msg, []byte("timestamp")) + 10
	for name, change := range map[string]func(*bindingCircuit){
		"zero-ttl":   func(b *bindingCircuit) { b.TTL = 0 },
		"wide-ttl":   func(b *bindingCircuit) { b.TTL = uint64(1<<32) + ttl },
		"limb-order": func(b *bindingCircuit) { b.High, b.Low = b.Low, b.High },
		"key":        func(b *bindingCircuit) { b.Key[1] = uints.NewU8(1) },
		"ca":         func(b *bindingCircuit) { b.CA[1] = uints.NewU8(1) },
		"tag":        func(b *bindingCircuit) { b.Tag[1] = uints.NewU8(1) },
		"boot":       func(b *bindingCircuit) { b.Message = paddedMessage(att.Message) },
		"expiry": func(b *bindingCircuit) {
			bad := bytes.Clone(msg)
			binary.BigEndian.PutUint64(bad[ts:], statement.MaxTime-ttl*1000+1)
			b.Message = paddedMessage(bad)
		},
		"debug-pcr":     func(b *bindingCircuit) { copy(b.Message[pcr:], uints.NewU8Array(make([]byte, 48))) },
		"duplicate-pcr": func(b *bindingCircuit) { b.Message[pcr+48] = uints.NewU8(0) },
		"measurement":   func(b *bindingCircuit) { b.Message[pcr] = uints.NewU8(msg[pcr] ^ 1) },
		"nonce-length":  func(b *bindingCircuit) { b.Message[len(msg)-34] = uints.NewU8(31) },
		"padding":       func(b *bindingCircuit) { b.Message[len(msg)] = uints.NewU8(1) },
	} {
		t.Run(name, func(t *testing.T) {
			bad := w
			change(&bad)
			if err := solve(&bad); err == nil {
				t.Fatal("accepted modified registration")
			}
		})
	}
}
