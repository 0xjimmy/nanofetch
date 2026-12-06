// Package relation defines the fixed Nitro observation circuit.
package relation

import (
	"crypto/ecdsa"
	"github.com/0xjimmy/nanofetch/packages/circuits/statement"
	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/std/hash/sha2"
	"github.com/consensys/gnark/std/math/cmp"
	"github.com/consensys/gnark/std/math/uints"
	"math/big"
)

const (
	MaxMessage = 4591
	MaxCert    = 1024
	MaxBody    = 896
)

type Circuit struct {
	High      v `gnark:",public"`
	Low       v `gnark:",public"`
	Message   [MaxMessage]uints.U8
	Payload   [statement.MaxCanonical]uints.U8
	Signature [96]uints.U8
}

func timeComparator(api frontend.API) *cmp.BoundedComparator {
	return cmp.NewBoundedComparator(api, new(big.Int).Lsh(big.NewInt(1), 64), false)
}
func sha256(api frontend.API, data []v, length v) []v {
	h, err := sha2.New(api)
	if err != nil {
		panic(err)
	}
	h.Write(asU8(data))
	if length == nil {
		return byteVars(h.Sum())
	}
	return byteVars(h.FixedLengthSum(length))
}
func (r *reader) certSpan() span {
	r.expect(0x59)
	n := number(r.API, r.take(2))
	r.between(n, 256, MaxCert)
	s := span{r.pos, n}
	r.pos = r.end(s)
	return s
}
func (c *Circuit) Define(api frontend.API) error {
	r := newReader(api, c.Message[:])
	r.expect(0x84)
	r.text("Signature1")
	r.expect(0x44, 0xa1, 1, 0x38, 0x22, 0x40, 0x59)
	size := number(api, r.take(2))
	n := api.Add(r.pos, size)
	r.between(n, 1, MaxMessage)
	msg := byteVars(c.Message[:])
	for i, b := range msg {
		api.AssertIsEqual(api.Mul(r.small.IsLessEq(n, i), b), 0)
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
	observedBytes := r.take(8)
	observed := number(api, observedBytes)
	api.ToBinary(observed, 63)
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
	root, rootHash, err := protocol.ParseAWSNitroRoot()
	if err != nil {
		return err
	}
	pinned := r.certSpan()
	api.AssertIsEqual(pinned.size, len(root.Raw))
	at := r
	at.pos = pinned.start
	at.expect(root.Raw...)
	point, err := root.PublicKey.(*ecdsa.PublicKey).Bytes()
	if err != nil {
		return err
	}
	name := make([]byte, 195)
	copy(name, root.RawSubject)
	parent := issuer{literal(name), literal(point[1:]), root.NotBefore.UnixMilli(), root.NotAfter.UnixMilli()}
	for i := 0; i < 3; i++ {
		parent = r.certificate(r.certSpan(), parent, i)
	}
	parent = r.certificate(leaf, parent, 3)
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
	signature := byteVars(c.Signature[:])
	verifySignature(api, parent.key, sha384(r, msg, n), signature[:48], signature[48:])
	clock := timeComparator(api)
	clock.AssertIsLessEq(parent.from, observed)
	clock.AssertIsLessEq(observed, parent.until)
	p := byteVars(c.Payload[:])
	length := api.Add(protocol.PayloadHeaderBytes, number(api, p[179:181]))
	r.between(length, protocol.PayloadHeaderBytes, len(p))
	for i, b := range p {
		api.ToBinary(b, 8)
		if i >= protocol.PayloadHeaderBytes {
			api.AssertIsEqual(api.Mul(r.small.IsLessEq(length, i), b), 0)
		}
	}
	equal(api, p[:2], literal([]byte{0, byte(protocol.ProtocolVersion)}))
	start := number(api, p[130:138])
	api.AssertIsDifferent(start, 0)
	clock.AssertIsLessEq(start, observed)
	source := number(api, p[139:147])
	api.AssertIsEqual(p[138], api.Sub(1, api.IsZero(source)))
	nonzero(api, p[147:179])
	label := literal([]byte("nanofetch:observe:v2"))
	equal(api, userData, sha256(api, join(label, p), api.Add(len(label), length)))
	policy := sha256(api, join(literal([]byte("nanofetch:policy:v2")), p[:2], literal(rootHash[:]), pcrs, p[98:130], p[34:98]), nil)
	label = literal([]byte(statement.ResultDomain))
	result := sha256(api, join(label, p[130:138], observedBytes, p[138:]), api.Add(length, len(label)+8-130))
	digest := sha256(api, join(literal([]byte(statement.StatementDomain)), policy, p[2:34], result, bigEndian(api, parent.from, 8), bigEndian(api, parent.until, 8)), nil)
	api.AssertIsEqual(c.High, number(api, digest[:16]))
	api.AssertIsEqual(c.Low, number(api, digest[16:]))
	return nil
}
