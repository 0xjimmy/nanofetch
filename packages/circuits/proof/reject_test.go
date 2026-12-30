package proof

import (
	"bytes"
	"crypto/sha256"
	"testing"

	"github.com/0xjimmy/nanofetch/packages/circuits/compact"
	"github.com/consensys/gnark-crypto/ecc"
	curve "github.com/consensys/gnark-crypto/ecc/bls12-381"
	"github.com/consensys/gnark-crypto/ecc/bls12-381/fp"
	"github.com/consensys/gnark/backend/groth16"
	g16 "github.com/consensys/gnark/backend/groth16/bls12-381"
)

func TestRejectProofEncoding(t *testing.T) {
	s := session(t, "session-valid.json")
	raw := s.RegistrationProof
	vk := fixtureKey(t)
	keyBytes := read(t, vectors+"/compact.key")
	key, err := compact.Load(keyBytes, sha256.Sum256(keyBytes))
	if err != nil {
		t.Fatal(err)
	}
	reject := func(b []byte) {
		t.Helper()
		if _, err := compact.DecodeProof(b); err == nil || Verify(vk, s.SessionID, b) == nil || key.Verify(b, s.SessionID) {
			t.Fatal("accepted malformed proof")
		}
	}
	reject(raw[:384])
	reject(raw[:480])
	reject(raw[:575])
	reject(append(bytes.Clone(raw), 0))

	j1 := curve.GeneratePointNotInG1(fp.One())
	var g1 curve.G1Affine
	g1.FromJacobian(&j1)
	var g2 curve.G2Affine
	g2.X.SetOne()
	j2 := curve.GeneratePointNotInG2(g2.X)
	g2.FromJacobian(&j2)
	if !g1.IsOnCurve() || !g2.IsOnCurve() || g1.IsInSubGroup() || g2.IsInSubGroup() {
		t.Fatal("invalid subgroup test points")
	}
	offsets := [...]int{0, 96, 288, 384, 480, 576}
	for i, name := range []string{"Ar", "Bs", "Krs", "Commitment", "CommitmentPok"} {
		t.Run(name, func(t *testing.T) {
			b := bytes.Clone(raw)
			point := b[offsets[i]:offsets[i+1]]
			clear(point)
			reject(b)
			point[0] = 0x40 // gnark infinity
			reject(b)
			point[0] = 0x80 // compressed
			reject(b)
			point[0] = 0
			point[len(point)-1] = 1 // off curve
			reject(b)
			if i == 1 {
				copy(point, g2.Marshal())
			} else {
				copy(point, g1.Marshal())
			}
			reject(b)
			for j := 0; j < len(point); j += fp.Bytes {
				copy(b, raw)
				fp.Modulus().FillBytes(point[j : j+fp.Bytes])
				reject(b)
			}
		})
	}
}

func TestRejectKey(t *testing.T) {
	s := session(t, "session-valid.json")
	reject := func(vk groth16.VerifyingKey) {
		t.Helper()
		if Verify(vk, s.SessionID, s.RegistrationProof) == nil || Export(t.TempDir(), vk) == nil {
			t.Fatal("accepted invalid key")
		}
	}
	reject(nil)
	reject(groth16.NewVerifyingKey(ecc.BN254))
	for _, mutate := range []func(*g16.VerifyingKey){
		func(k *g16.VerifyingKey) { k.G1.K = k.G1.K[:3] },
		func(k *g16.VerifyingKey) { k.CommitmentKeys = nil },
		func(k *g16.VerifyingKey) { k.PublicAndCommitmentCommitted = nil },
		func(k *g16.VerifyingKey) { k.PublicAndCommitmentCommitted = [][]int{{1}} },
		func(k *g16.VerifyingKey) { k.CommitmentKeys[0].G.SetInfinity() },
		func(k *g16.VerifyingKey) { k.G1.K[1].SetInfinity() },
	} {
		vk := fixtureKey(t)
		mutate(vk)
		reject(vk)
	}
	vk := fixtureKey(t)
	vk.G2.Gamma.Neg(&vk.G2.Gamma)
	if Verify(vk, s.SessionID, s.RegistrationProof) == nil {
		t.Fatal("used stale verifier precomputation")
	}

	b := read(t, vectors+"/compact.key")
	if _, err := compact.Load(b, [32]byte{}); err == nil {
		t.Fatal("accepted wrong digest")
	}
	for _, raw := range [][]byte{b[:len(b)-1], append(bytes.Clone(b), 0)} {
		if _, err := compact.Load(raw, sha256.Sum256(raw)); err == nil {
			t.Fatal("accepted wrong key length")
		}
	}
	for _, offset := range []int{0, 96, 288, 480, 672, 864, 1056, 1152, 1248, 1344} {
		bad := bytes.Clone(b)
		fp.Modulus().FillBytes(bad[offset : offset+fp.Bytes])
		if _, err := compact.Load(bad, sha256.Sum256(bad)); err == nil {
			t.Fatal("accepted noncanonical key point", offset)
		}
	}
}
