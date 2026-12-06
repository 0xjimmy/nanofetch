package relation

import (
	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/std/algebra/emulated/sw_emulated"
	"github.com/consensys/gnark/std/math/emulated"
	"github.com/consensys/gnark/std/signature/ecdsa"
)

type span struct{ start, size v }

func (r reader) end(s span) v { return r.Add(s.start, s.size) }

// Read a definite, minimal DER length and leave the cursor at the content.
func (r *reader) der(tag byte) span {
	r.expect(tag)
	first := r.byte()
	a := r.at(r.pos)
	b := r.at(r.Add(r.pos, 1))
	one := r.IsZero(r.Sub(first, 129))
	two := r.IsZero(r.Sub(first, 130))
	long := r.Add(one, two)
	r.AssertIsEqual(long, r.ToBinary(first, 8)[7])
	r.AssertIsEqual(r.Mul(one, r.Sub(1, r.ToBinary(a, 8)[7])), 0)
	r.AssertIsEqual(r.Mul(two, r.IsZero(a)), 0)
	r.pos = r.Add(r.pos, one, r.Mul(2, two))
	return span{r.pos, r.Select(one, a, r.Select(two, r.Add(r.Mul(a, 256), b), first))}
}
func (r *reader) utc() v {
	r.expect(0x17, 13)
	var pairs [6]v
	for i := range pairs {
		a, b := r.byte(), r.byte()
		r.between(a, 48, 57)
		r.between(b, 48, 57)
		pairs[i] = r.Sub(r.Add(r.Mul(10, a), b), 528)
	}
	r.expect('Z')
	year, month, day, hour, minute, second := pairs[0], pairs[1], pairs[2], pairs[3], pairs[4], pairs[5]
	r.between(year, 0, 49)
	r.between(month, 1, 12)
	r.between(hour, 0, 23)
	r.between(minute, 0, 59)
	r.between(second, 0, 59)
	yearBits := r.ToBinary(year, 6)
	leap := r.IsZero(r.FromBinary(yearBits[:2]...))
	priorLeaps := r.FromBinary(r.ToBinary(r.Add(year, 3), 6)[2:]...)
	days := r.Add(10957, r.Mul(365, year), priorLeaps, r.Sub(day, 1))
	var limit v = 0
	for i, n := range []int{31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31} {
		var length v = n
		if i == 1 {
			length = r.Add(n, leap)
		}
		limit = r.Add(limit, r.Mul(length, r.IsZero(r.Sub(month, i+1))))
		days = r.Add(days, r.Mul(length, r.small.IsLess(i+1, month)))
	}
	r.between(day, 1, limit)
	return r.Mul(1000, r.Add(r.Mul(days, 86400), r.Mul(hour, 3600), r.Mul(minute, 60), second))
}

var signatureAlgorithm = []byte{0x30, 10, 6, 8, 0x2a, 0x86, 0x48, 0xce, 0x3d, 4, 3, 3}
var spki = []byte{0x30, 0x76, 0x30, 0x10, 6, 7, 0x2a, 0x86, 0x48, 0xce, 0x3d, 2, 1, 6, 5, 0x2b, 0x81, 4, 0, 0x22, 3, 0x62, 0, 4}

// Read a positive integer. DER permits a leading zero only to clear the sign bit.
func (r *reader) integer(max int) span {
	s := r.der(2)
	r.between(s.size, 1, max+1)
	a := r.at(s.start)
	z := r.IsZero(a)
	r.AssertIsEqual(r.ToBinary(a, 8)[7], 0)
	high := r.ToBinary(r.at(r.Add(s.start, 1)), 8)[7]
	r.AssertIsEqual(r.Mul(z, r.Sub(1, high)), 0)
	n := r.Sub(s.size, z)
	r.between(n, 1, max)
	r.pos = r.end(s)
	return span{r.Add(s.start, z), n}
}
func (r *reader) scalar() []v {
	s := r.integer(48)
	inds := make([]v, 48)
	for i := range inds {
		used := r.small.IsLess(47-i, s.size)
		inds[i] = r.Select(used, r.Sub(r.end(s), 48-i), MaxMessage)
	}
	return r.table.Lookup(inds...)
}
func (r *reader) name(level int) []v {
	start := r.pos
	name := r.der(0x30)
	fields := [][]byte{{6, 10, 11, 3}, {3, 11, 10, 6, 8, 7}, {6, 8, 7, 10, 11, 3}, {6, 8, 7, 10, 11, 3}}[level]
	for _, oid := range fields {
		set := r.der(0x31)
		seq := r.der(0x30)
		r.expect(6, 3, 0x55, 4, oid)
		tag := byte(0x0c)
		if oid == 6 {
			tag = 0x13
		}
		val := r.der(tag)
		r.between(val.size, 1, 64)
		for _, b := range r.padded(val.start, val.size, 64) {
			r.ToBinary(b, 7)
		}
		r.pos = r.end(val)
		r.AssertIsEqual(r.pos, r.end(seq))
		r.AssertIsEqual(r.pos, r.end(set))
	}
	r.AssertIsEqual(r.pos, r.end(name))
	return r.padded(start, r.Sub(r.pos, start), 195)
}
func (r *reader) extension(oid byte, critical bool, read func()) {
	outer := r.der(0x30)
	r.expect(6, 3, 0x55, 0x1d, oid)
	if critical {
		r.expect(1, 1, 255)
	}
	value := r.der(4)
	read()
	r.AssertIsEqual(r.pos, r.end(value))
	r.AssertIsEqual(r.pos, r.end(outer))
}
func (r *reader) extensions(level int) {
	wrapper := r.der(0xa3)
	seq := r.der(0x30)
	r.extension(19, true, func() {
		if level == 3 {
			r.expect(0x30, 0)
			return
		}
		r.expect(0x30, 6, 1, 1, 255, 2, 1)
		r.between(r.byte(), 2-level, 127)
	})
	usage := func() {
		r.extension(15, level < 3, func() {
			switch level {
			case 0, 1:
				r.expect(3, 2, 1, 0x86)
			case 2:
				r.expect(3, 2, 2, 4)
			case 3:
				r.expect(3, 2, 6, 0xc0)
			}
		})
	}
	ski := func() { r.extension(14, false, func() { r.expect(4, 20); r.pos = r.Add(r.pos, 20) }) }
	aki := func() { r.extension(35, false, func() { r.expect(0x30, 22, 0x80, 20); r.pos = r.Add(r.pos, 20) }) }
	switch level {
	case 0, 1:
		aki()
		ski()
		usage()
		r.extension(31, false, func() {
			outer := r.der(0x30)
			point := r.der(0x30)
			dist := r.der(0xa0)
			full := r.der(0xa0)
			uri := r.der(0x86)
			r.between(uri.size, 1, 255)
			r.pos = r.end(uri)
			for _, s := range []span{full, dist, point, outer} {
				r.AssertIsEqual(r.pos, r.end(s))
			}
		})
	case 2:
		usage()
		ski()
		aki()
	case 3:
		usage()
	}
	r.AssertIsEqual(r.pos, r.end(seq))
	r.AssertIsEqual(r.pos, r.end(wrapper))
}
func bitsBE(api frontend.API, raw []v) []v {
	bits := make([]v, 0, 8*len(raw))
	for i := len(raw) - 1; i >= 0; i-- {
		bits = append(bits, api.ToBinary(raw[i], 8)...)
	}
	return bits
}
func verifySignature(api frontend.API, key, digest, r, s []v) {
	nonzero(api, key)
	nonzero(api, r)
	nonzero(api, s)
	fp, err := emulated.NewField[emulated.P384Fp](api)
	if err != nil {
		panic(err)
	}
	fr, err := emulated.NewField[emulated.P384Fr](api)
	if err != nil {
		panic(err)
	}
	x := fp.FromBits(bitsBE(api, key[:48])...)
	y := fp.FromBits(bitsBE(api, key[48:])...)
	fp.AssertIsInRange(x)
	fp.AssertIsInRange(y)
	pk := ecdsa.PublicKey[emulated.P384Fp, emulated.P384Fr]{X: *x, Y: *y}
	params := sw_emulated.GetP384Params()
	curve, err := sw_emulated.New[emulated.P384Fp, emulated.P384Fr](api, params)
	if err != nil {
		panic(err)
	}
	point := sw_emulated.AffinePoint[emulated.P384Fp](pk)
	curve.AssertIsOnCurve(&point)
	sig := ecdsa.Signature[emulated.P384Fr]{R: *fr.FromBits(bitsBE(api, r)...), S: *fr.FromBits(bitsBE(api, s)...)}
	fr.AssertIsInRange(&sig.R)
	fr.AssertIsInRange(&sig.S)
	pk.Verify(api, params, fr.FromBits(bitsBE(api, digest)...), &sig)
}

type issuer struct {
	name, key   []v
	from, until v
}

func (r reader) certificate(s span, parent issuer, level int) issuer {
	r.pos = s.start
	cert := r.der(0x30)
	r.AssertIsEqual(r.end(cert), r.end(s))
	start := r.pos
	tbs := r.der(0x30)
	r.expect(0xa0, 3, 2, 1, 2)
	r.integer(20)
	r.expect(signatureAlgorithm...)
	// Compare the full DER name (including its length) with the signed issuer subject.
	startName := r.pos
	name := r.der(0x30)
	r.pos = r.end(name)
	equal(r.API, parent.name, r.padded(startName, r.Sub(r.pos, startName), 195))
	interval := r.der(0x30)
	from, until := r.utc(), r.utc()
	r.AssertIsEqual(r.pos, r.end(interval))
	subject := r.name(level)
	r.expect(spki...)
	key := r.take(96)
	r.extensions(level)
	r.AssertIsEqual(r.pos, r.end(tbs))
	n := r.Sub(r.pos, start)
	msg := r.padded(start, n, MaxBody)
	r.expect(signatureAlgorithm...)
	sigBits := r.der(3)
	r.expect(0)
	sig := r.der(0x30)
	sr, ss := r.scalar(), r.scalar()
	for _, part := range []span{sig, sigBits, cert} {
		r.AssertIsEqual(r.pos, r.end(part))
	}
	verifySignature(r.API, parent.key, sha384(r, msg, n), sr, ss)
	clock := timeComparator(r.API)
	from = r.Select(clock.IsLess(from, parent.from), parent.from, from)
	until = clock.Min(until, parent.until)
	return issuer{subject, key, from, until}
}
