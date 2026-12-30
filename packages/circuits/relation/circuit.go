// Package relation defines the V1 Nitro registration circuit.
package relation

import (
	"crypto/ecdsa"
	"math/big"

	"github.com/0xjimmy/nanofetch/packages/circuits/nitro"
	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/std/hash/sha2"
	"github.com/consensys/gnark/std/math/cmp"
	"github.com/consensys/gnark/std/math/uints"
)

const (
	MaxMessage = nitro.MaxMessage
	MaxCert    = nitro.MaxCert
	MaxBody    = nitro.MaxBody
)

type Circuit struct {
	High                        v `gnark:",public"`
	Low                         v `gnark:",public"`
	Message                     [MaxMessage]uints.U8
	ReleaseTag, CaHash, KeyHash [32]uints.U8
	TTLSeconds                  v
	Signature                   [96]uints.U8
}

func timeComparator(api frontend.API) *cmp.BoundedComparator {
	return cmp.NewBoundedComparator(api, new(big.Int).Lsh(big.NewInt(1), 64), false)
}

func digest(api frontend.API, tag string, parts ...[]v) []v {
	h, err := sha2.New(api)
	if err != nil {
		panic(err)
	}
	h.Write(uints.NewU8Array([]byte("nanofetch:" + tag + ":v1")))
	for _, part := range parts {
		h.Write(asU8(part))
	}
	return byteVars(h.Sum())
}

func (r *reader) certSpan() span {
	r.expect(0x59)
	n := number(r.API, r.take(2))
	r.between(n, 256, MaxCert)
	s := span{r.pos, n}
	r.pos = r.end(s)
	return s
}

type evidence struct {
	issued                   v
	pcrs, userData, rootHash []v
}

func (c *Circuit) Define(api frontend.API) error {
	att, err := c.verifyNitro(api)
	if err != nil {
		return err
	}
	c.register(api, att)
	return nil
}

// readMessage consumes the complete Sig_structure. A valid one determines a
// canonical Sign1 envelope with empty unprotected headers and a fixed signature.
// Even with the optional outer tag this is smaller than MaxDocument.
func (r *reader) readMessage(msg []v, root []byte) (evidence, [4]span, v, []v) {
	api := r.API
	r.expect([]byte(nitro.SigPrefix)...)
	size := number(api, r.take(2))
	n := api.Add(r.pos, size)
	api.AssertIsDifferent(n, 0)
	msgMask := prefixMask(api, n, MaxMessage)

	for i, b := range msg {
		api.AssertIsEqual(api.Mul(api.Sub(1, msgMask[i]), b), 0)
		api.ToBinary(b, 8)
	}
	r.expect(0xbf)
	r.text("module_id")
	hdr := r.byte()
	long := api.IsZero(api.Sub(hdr, 0x78))
	size = r.Select(long, r.at(r.pos), r.Sub(hdr, 0x60))
	r.between(size, r.Select(long, 24, 1), r.Select(long, 128, 23))
	r.pos = r.Add(r.pos, long)
	for _, b := range r.padded(r.pos, size, 128) {
		api.ToBinary(b, 7)
	}
	r.pos = r.Add(r.pos, size)
	r.text("digest")
	r.text("SHA384")
	r.text("timestamp")
	r.expect(0x1b)
	issued := number(api, r.take(8))
	r.text("pcrs")
	r.expect(0xb0)
	var pcrs []v
	for i := 0; i < 16; i++ {
		r.expect(byte(i), 0x58, 48)
		if i < 3 {
			b := r.take(48)
			nonzero(api, b)
			pcrs = append(pcrs, b...)
		} else {
			r.pos = api.Add(r.pos, 48)
		}
	}
	r.text("certificate")
	leaf := r.certSpan()
	r.text("cabundle")
	r.expect(0x84)
	pinned := r.certSpan()
	api.AssertIsEqual(pinned.size, len(root))
	at := *r
	at.pos = pinned.start
	at.expect(root...)
	chain := [4]span{r.certSpan(), r.certSpan(), r.certSpan(), leaf}
	r.text("public_key")
	r.expect(0xf6)
	r.text("user_data")
	r.expect(0x58, 32)
	userData := r.take(32)
	r.text("nonce")
	r.expect(0x58, 32)
	r.pos = api.Add(r.pos, 32)
	r.expect(0xff)
	api.AssertIsEqual(r.pos, n)
	return evidence{issued: issued, pcrs: pcrs, userData: userData}, chain, n, msgMask
}

func (c *Circuit) verifyNitro(api frontend.API) (evidence, error) {
	root, rootHash, err := nitro.Root()
	if err != nil {
		return evidence{}, err
	}
	r := newReader(api, c.Message[:])
	msg := byteVars(c.Message[:])
	att, chain, n, msgMask := r.readMessage(msg, root.Raw)
	att.rootHash = literal(rootHash[:])
	point, err := root.PublicKey.(*ecdsa.PublicKey).Bytes()
	if err != nil {
		return evidence{}, err
	}
	name := make([]byte, nitro.MaxName)
	copy(name, root.RawSubject)
	parent := issuer{literal(name), literal(point[1:]), literal(root.SubjectKeyId), root.NotBefore.UnixMilli(), root.NotAfter.UnixMilli()}
	for level, cert := range chain {
		parent = r.certificate(cert, parent, level)
	}
	signature := byteVars(c.Signature[:])
	verifySignature(api, parent.key, sha384(r, msg, n, msgMask), signature[:48], signature[48:])
	clock := timeComparator(api)
	clock.AssertIsLessEq(parent.from, att.issued)
	clock.AssertIsLessEq(att.issued, parent.until)
	return att, nil
}

// The verifier checks its configured cap when reconstructing the public limbs.
func (c *Circuit) register(api frontend.API, att evidence) {
	tag, ca, key := byteVars(c.ReleaseTag[:]), byteVars(c.CaHash[:]), byteVars(c.KeyHash[:])
	for _, b := range join(tag, ca, key) {
		api.ToBinary(b, 8)
	}
	api.AssertIsDifferent(c.TTLSeconds, 0)
	ttl := bigEndian(api, c.TTLSeconds, 4)
	api.AssertIsDifferent(att.issued, 0)
	api.ToBinary(att.issued, 53)
	expires := api.Add(att.issued, api.Mul(c.TTLSeconds, 1000))
	api.ToBinary(expires, 53)
	equal(api, att.userData, digest(api, "boot", tag, ca, key, ttl))
	deployment := digest(api, "deployment", tag, literal([]byte{0, 1}), att.rootHash, att.pcrs, ca)
	id := digest(api, "register", deployment, key, bigEndian(api, att.issued, 8), bigEndian(api, expires, 8))
	api.ToBinary(c.High, 128)
	api.ToBinary(c.Low, 128)
	api.AssertIsEqual(c.High, number(api, id[:16]))
	api.AssertIsEqual(c.Low, number(api, id[16:]))
}
