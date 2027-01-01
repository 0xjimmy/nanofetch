package proof

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"

	curve "github.com/consensys/gnark-crypto/ecc/bls12-381"
	"github.com/consensys/gnark-crypto/ecc/bls12-381/fp"
	"github.com/consensys/gnark/backend/groth16"
	g16 "github.com/consensys/gnark/backend/groth16/bls12-381"
	"github.com/consensys/gnark/backend/solidity"
	"golang.org/x/crypto/sha3"
)

// Export writes public verifier artifacts. The ceremony owns registration.vk.
func Export(dir string, key groth16.VerifyingKey) error {
	vk, err := checkedKey(key)
	if err != nil {
		return err
	}
	var contract bytes.Buffer
	if err := vk.ExportSolidity(&contract, solidity.WithHashToFieldFunction(sha3.NewLegacyKeccak256())); err != nil {
		return err
	}
	raw, description, err := encodeKey(vk)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0755); err != nil {
		return err
	}
	for name, data := range map[string][]byte{"compact.key": raw, "vk.json": description, "Verifier.sol": contract.Bytes()} {
		if err := os.WriteFile(filepath.Join(dir, name), data, 0644); err != nil {
			return err
		}
	}
	return nil
}

func encodeKey(vk *g16.VerifyingKey) ([]byte, []byte, error) {
	raw := make([]byte, 0, 1440)
	g1 := func(p *curve.G1Affine) string {
		b := p.RawBytes()
		raw = append(raw, b[:]...)
		return fmt.Sprintf("0x%x", b)
	}
	// The key uses c0 || c1 without EIP-2537 padding. The proof keeps gnark's c1 || c0.
	g2 := func(p *curve.G2Affine) string {
		start := len(raw)
		for _, f := range []*fp.Element{&p.X.A0, &p.X.A1, &p.Y.A0, &p.Y.A1} {
			b := f.Bytes()
			raw = append(raw, b[:]...)
		}
		return fmt.Sprintf("0x%x", raw[start:])
	}
	var neg curve.G2Affine
	alpha := g1(&vk.G1.Alpha)
	beta := g2(neg.Neg(&vk.G2.Beta))
	gamma := g2(neg.Neg(&vk.G2.Gamma))
	delta := g2(neg.Neg(&vk.G2.Delta))
	g := g2(&vk.CommitmentKeys[0].G)
	sigma := g2(&vk.CommitmentKeys[0].GSigmaNeg)
	var k [4]string
	for i := range k {
		k[i] = g1(&vk.G1.K[i])
	}
	description, err := json.MarshalIndent(map[string]any{
		"alpha": alpha, "betaNeg": beta, "gammaNeg": gamma, "deltaNeg": delta,
		"pedersenG": g, "pedersenGSigmaNeg": sigma, "K": k,
	}, "", "  ")
	return raw, append(description, '\n'), err
}
