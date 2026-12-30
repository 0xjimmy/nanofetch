package nitro

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/x509"
	"fmt"

	"golang.org/x/crypto/cryptobyte"
	"golang.org/x/crypto/cryptobyte/asn1"
)

const (
	ES384Algorithm = "\x30\x0a\x06\x08\x2a\x86\x48\xce\x3d\x04\x03\x03"
	P384SPKI       = "\x30\x76\x30\x10\x06\x07\x2a\x86\x48\xce\x3d\x02\x01\x06\x05\x2b\x81\x04\x00\x22\x03\x62\x00\x04"
)

// SubjectFields gives the ordered X.520 attribute numbers in each Nitro name.
func SubjectFields(level int) []byte {
	switch level {
	case 0:
		return []byte{6, 10, 11, 3}
	case 1:
		return []byte{3, 11, 10, 6, 8, 7}
	default:
		return []byte{6, 8, 7, 10, 11, 3}
	}
}

func KeyUsageDER(level int) []byte {
	switch level {
	case 0, 1:
		return []byte{3, 2, 1, 0x86}
	case 2:
		return []byte{3, 2, 2, 4}
	default:
		return []byte{3, 2, 6, 0xc0}
	}
}

func covers(cert *x509.Certificate, ms uint64) bool {
	return cert.NotBefore.UnixMilli() <= int64(ms) && int64(ms) <= cert.NotAfter.UnixMilli()
}

func consume(s *cryptobyte.String, prefix []byte) bool {
	return bytes.HasPrefix(*s, prefix) && s.Skip(len(prefix))
}

func subject(raw []byte, level int) bool {
	s := cryptobyte.String(raw)
	var name cryptobyte.String
	if len(raw) > MaxName || !s.ReadASN1(&name, asn1.SEQUENCE) || !s.Empty() {
		return false
	}
	for _, oid := range SubjectFields(level) {
		var set, seq, value cryptobyte.String
		tag := asn1.UTF8String
		if oid == 6 {
			tag = asn1.PrintableString
		}
		if !name.ReadASN1(&set, asn1.SET) || !set.ReadASN1(&seq, asn1.SEQUENCE) || !set.Empty() ||
			!consume(&seq, []byte{6, 3, 0x55, 4, oid}) || !seq.ReadASN1(&value, tag) || !seq.Empty() ||
			len(value) > 64 || !ascii(value) {
			return false
		}
		if oid == 6 && string(value) != "US" {
			return false
		}
	}
	return name.Empty()
}

func extension(seq *cryptobyte.String, oid byte, critical bool) cryptobyte.String {
	var ext, value cryptobyte.String
	if !seq.ReadASN1(&ext, asn1.SEQUENCE) || !consume(&ext, []byte{6, 3, 0x55, 0x1d, oid}) ||
		(critical && !consume(&ext, []byte{1, 1, 255})) ||
		!ext.ReadASN1(&value, asn1.OCTET_STRING) || !ext.Empty() {
		return nil
	}
	return value
}

func extensions(tbs *cryptobyte.String, parent *x509.Certificate, level int) bool {
	var wrapper, seq cryptobyte.String
	if !tbs.ReadASN1(&wrapper, 0xa3) || !wrapper.ReadASN1(&seq, asn1.SEQUENCE) || !wrapper.Empty() {
		return false
	}
	basic := extension(&seq, 19, true)
	usage := func() bool { return bytes.Equal(extension(&seq, 15, level < 3), KeyUsageDER(level)) }
	if level == 3 {
		return bytes.Equal(basic, []byte{0x30, 0}) && usage() && seq.Empty()
	}
	if !consume(&basic, []byte{0x30, 6, 1, 1, 255, 2, 1}) || len(basic) != 1 || int(basic[0]) < 2-level || basic[0] > 127 {
		return false
	}
	ski := func() bool {
		v := extension(&seq, 14, false)
		return consume(&v, []byte{4, 20}) && len(v) == 20
	}
	aki := func() bool {
		v := extension(&seq, 35, false)
		return consume(&v, []byte{0x30, 22, 0x80, 20}) && len(v) == 20 && bytes.Equal(v, parent.SubjectKeyId)
	}
	if level == 2 {
		return usage() && ski() && aki() && seq.Empty()
	}
	if !aki() || !ski() || !usage() {
		return false
	}
	crl := extension(&seq, 31, false)
	for _, tag := range []asn1.Tag{asn1.SEQUENCE, asn1.SEQUENCE, 0xa0, 0xa0, 0x86} {
		var item cryptobyte.String
		if !crl.ReadASN1(&item, tag) || !crl.Empty() {
			return false
		}
		crl = item
	}
	return len(crl) <= 255 && ascii(crl) && seq.Empty()
}

// x509 validates the key, calendar dates and signature. Also restrict the DER
// to the grammar in the circuit. Each nested sequence must end exactly.
func profile(cert, parent *x509.Certificate, level int) bool {
	der := cryptobyte.String(cert.Raw)
	var outer, tbs, serial, validity, signature cryptobyte.String
	if !der.ReadASN1(&outer, asn1.SEQUENCE) || !der.Empty() ||
		!outer.ReadASN1(&tbs, asn1.SEQUENCE) || !consume(&outer, []byte(ES384Algorithm)) ||
		!outer.ReadASN1(&signature, asn1.BIT_STRING) || !outer.Empty() ||
		!consume(&signature, []byte{0}) || !bytes.Equal(signature, cert.Signature) {
		return false
	}
	if !consume(&tbs, []byte{0xa0, 3, 2, 1, 2}) || !tbs.ReadASN1(&serial, asn1.INTEGER) ||
		cert.SerialNumber.Sign() <= 0 || cert.SerialNumber.BitLen() > 160 ||
		!consume(&tbs, []byte(ES384Algorithm)) || !consume(&tbs, parent.RawSubject) ||
		!tbs.ReadASN1(&validity, asn1.SEQUENCE) {
		return false
	}
	for range 2 {
		var utc cryptobyte.String
		if !validity.ReadASN1(&utc, asn1.UTCTime) || len(utc) != 13 || utc[12] != 'Z' || utc[0] > '4' {
			return false
		}
		for _, b := range utc[:12] {
			if b < '0' || b > '9' {
				return false
			}
		}
	}
	return validity.Empty() && subject(cert.RawSubject, level) && consume(&tbs, cert.RawSubject) &&
		consume(&tbs, []byte(P384SPKI)) && tbs.Skip(96) && extensions(&tbs, parent, level) && tbs.Empty()
}

func certificate(der []byte, parent *x509.Certificate, level int, ms uint64) (*x509.Certificate, error) {
	if len(der) > MaxCert {
		return nil, fmt.Errorf("certificate too large")
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, err
	}
	pub, ok := cert.PublicKey.(*ecdsa.PublicKey)
	if !ok || pub.Curve != elliptic.P384() || len(cert.RawTBSCertificate) > MaxBody ||
		!covers(cert, ms) || !profile(cert, parent, level) {
		return nil, fmt.Errorf("invalid Nitro certificate profile or validity")
	}
	if err := cert.CheckSignatureFrom(parent); err != nil {
		return nil, err
	}
	return cert, nil
}
