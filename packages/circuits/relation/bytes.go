package relation

import (
	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/std/lookup/logderivlookup"
	"github.com/consensys/gnark/std/math/cmp"
	"github.com/consensys/gnark/std/math/uints"
	"math/big"
)

type v = frontend.Variable

// All cursor positions are sums of byte lengths decoded from the signed message.
// The comparator bound also covers a malformed 16-bit DER length plus the cursor.
type reader struct {
	frontend.API
	table logderivlookup.Table
	small *cmp.BoundedComparator
	pos   v
}

func newReader(api frontend.API, msg []uints.U8) reader {
	t := logderivlookup.New(api)
	for _, b := range msg {
		t.Insert(b.Val)
	}
	// A zero sentinel for every masked slice element.
	t.Insert(0)
	return reader{api, t, cmp.NewBoundedComparator(api, big.NewInt(1<<24), false), 0}
}
func (r reader) at(pos v) v { return r.table.Lookup(pos)[0] }
func (r *reader) take(n int) []v {
	indices := make([]v, n)
	for i := range indices {
		indices[i] = r.Add(r.pos, i)
	}
	r.pos = r.Add(r.pos, n)
	return r.table.Lookup(indices...)
}
func (r *reader) byte() v { return r.take(1)[0] }
func (r *reader) expect(b ...byte) {
	for i, x := range r.take(len(b)) {
		r.AssertIsEqual(x, b[i])
	}
}
func (r *reader) text(s string)      { r.expect(byte(0x60 + len(s))); r.expect([]byte(s)...) }
func (r reader) between(x, lo, hi v) { r.small.AssertIsLessEq(lo, x); r.small.AssertIsLessEq(x, hi) }
func (r reader) padded(start, size v, budget int) []v {
	r.between(size, 0, budget)
	inds := make([]v, budget)
	for i := range inds {
		inds[i] = r.Select(r.small.IsLess(i, size), r.Add(start, i), MaxMessage)
	}
	return r.table.Lookup(inds...)
}
func number(api frontend.API, b []v) v {
	var x v = 0
	for _, y := range b {
		x = api.Add(api.Mul(x, 256), y)
	}
	return x
}
func bigEndian(api frontend.API, x v, width int) []v {
	b := api.ToBinary(x, width*8)
	out := make([]v, width)
	for i := range out {
		j := (width - 1 - i) * 8
		out[i] = api.FromBinary(b[j : j+8]...)
	}
	return out
}
func byteVars(raw []uints.U8) []v {
	out := make([]v, len(raw))
	for i, x := range raw {
		out[i] = x.Val
	}
	return out
}
func asU8(raw []v) []uints.U8 {
	out := make([]uints.U8, len(raw))
	for i, x := range raw {
		out[i] = uints.U8{Val: x}
	}
	return out
}
func literal(b []byte) []v { return byteVars(uints.NewU8Array(b)) }
func join(parts ...[]v) []v {
	var out []v
	for _, p := range parts {
		out = append(out, p...)
	}
	return out
}
func equal(api frontend.API, a, b []v) {
	if len(a) != len(b) {
		panic("mismatched widths")
	}
	for i := range a {
		api.AssertIsEqual(a[i], b[i])
	}
}
func nonzero(api frontend.API, b []v) {
	var sum v = 0
	for _, x := range b {
		sum = api.Add(sum, x)
	}
	api.AssertIsDifferent(sum, 0)
}
