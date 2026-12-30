package release

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"

	curve "github.com/consensys/gnark-crypto/ecc/bls12-381"
	update "github.com/consensys/gnark-crypto/ecc/bls12-381/mpcsetup"
	mpc "github.com/consensys/gnark/backend/groth16/bls12-381/mpcsetup"
	"golang.org/x/crypto/blake2b"
)

// See docs/research/backends.md and Golem Factory's contribution 0018.
// The header identifies the response. The two file hashes cover the next challenge.
const (
	challenge19Domain  = 1 << 27
	challenge19Size    = 77_309_411_488
	challenge19SHA256  = "7f311127652a83e3499e7d5e6c9a3dd78f6cb4bd27ea9ce8c1af3818a97adc8f"
	challenge19Blake2b = "5a26015ba27d8164152407da8f9b87e47593f17ae4c260e467bac2ba9dda6f66c15fa352487604d1350ef33a3bfedb0d99e37b619161e27545017366274df76b"
	response18Blake2b  = "6e3f4b98e6c205d0efa5abc917dd03e28864016df380936fa4e9865595c5d69863eff93e8badf8e6b8c8cbfd5ab3a415ef7ba50b86e124bd9bfcd3f9aab67124"
)

// importFilecoin checks the published artifact and all powers used by gnark.
// The challenge contains no attestations. Reviewers must authenticate those
// records and replay the original ceremony before approving this source.
func importFilecoin(root *os.Root, name string, domain uint64) (*mpc.Phase1, error) {
	f, err := ceremonyFile(root, name)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if info.Size() != challenge19Size {
		return nil, errors.New("expected full Filecoin challenge_19 size")
	}
	sha := sha256.New()
	blake, err := blake2b.New512(nil)
	if err != nil {
		return nil, err
	}
	r := bufio.NewReaderSize(io.TeeReader(f, io.MultiWriter(sha, blake)), 1<<20)
	powers, err := readChallenge(r, challenge19Domain, int(domain))
	if err != nil {
		return nil, err
	}
	if hex.EncodeToString(sha.Sum(nil)) != challenge19SHA256 || hex.EncodeToString(blake.Sum(nil)) != challenge19Blake2b {
		return nil, errors.New("Filecoin challenge_19 digest mismatch")
	}
	return importPowers(powers)
}

type challengePoint[T any] interface {
	*T
	SetBytes([]byte) (int, error)
	IsInfinity() bool
}

// SetBytes checks curve and subgroup membership. Only uncompressed, nonzero
// points belong in the Filecoin monomial format.
func readPowers[T any, P challengePoint[T]](r io.Reader, points []T, available, width int) error {
	var buf [curve.SizeOfG2AffineUncompressed]byte
	for i := range points {
		if _, err := io.ReadFull(r, buf[:width]); err != nil {
			return err
		}
		p := P(&points[i])
		if n, err := p.SetBytes(buf[:width]); err != nil || n != width || p.IsInfinity() {
			return fmt.Errorf("invalid Filecoin point %d", i)
		}
	}
	_, err := io.CopyN(io.Discard, r, int64(available-len(points))*int64(width))
	return err
}

func readChallenge(r io.Reader, available, n int) (*mpc.SrsCommons, error) {
	if n < 2 || n&(n-1) != 0 || n > available || available > challenge19Domain || available&(available-1) != 0 {
		return nil, errors.New("unsupported Filecoin domain")
	}
	var header [64]byte
	if _, err := io.ReadFull(r, header[:]); err != nil {
		return nil, err
	}
	if hex.EncodeToString(header[:]) != response18Blake2b {
		return nil, errors.New("unexpected Filecoin response digest")
	}
	const g1, g2 = curve.SizeOfG1AffineUncompressed, curve.SizeOfG2AffineUncompressed
	c := new(mpc.SrsCommons)
	c.G1.Tau = make([]curve.G1Affine, 2*n-1)
	c.G2.Tau = make([]curve.G2Affine, n)
	c.G1.AlphaTau = make([]curve.G1Affine, n)
	c.G1.BetaTau = make([]curve.G1Affine, n)
	if err := readPowers(r, c.G1.Tau, 2*available-1, g1); err != nil {
		return nil, fmt.Errorf("tau G1: %w", err)
	}
	if err := readPowers(r, c.G2.Tau, available, g2); err != nil {
		return nil, fmt.Errorf("tau G2: %w", err)
	}
	if err := readPowers(r, c.G1.AlphaTau, available, g1); err != nil {
		return nil, fmt.Errorf("alpha G1: %w", err)
	}
	if err := readPowers(r, c.G1.BetaTau, available, g1); err != nil {
		return nil, fmt.Errorf("beta G1: %w", err)
	}
	var beta [1]curve.G2Affine
	if err := readPowers(r, beta[:], 1, g2); err != nil {
		return nil, fmt.Errorf("beta G2: %w", err)
	}
	c.G2.Beta = beta[0]
	if _, err := io.ReadFull(r, header[:1]); err != io.EOF {
		return nil, errors.New("unexpected data after Filecoin beta G2")
	}
	_, _, gen1, gen2 := curve.Generators()
	if c.G1.Tau[0] != gen1 || c.G2.Tau[0] != gen2 {
		return nil, errors.New("wrong Filecoin generators")
	}
	var neg curve.G1Affine
	neg.Neg(&gen1)
	ok, err := curve.PairingCheck([]curve.G1Affine{c.G1.BetaTau[0], neg}, []curve.G2Affine{gen2, c.G2.Beta})
	if err != nil || !ok {
		return nil, errors.New("inconsistent Filecoin beta points")
	}
	if err := update.SameRatioMany(c.G1.Tau, c.G2.Tau, c.G1.AlphaTau, c.G1.BetaTau); err != nil {
		return nil, fmt.Errorf("inconsistent Filecoin powers: %w", err)
	}
	return c, nil
}

// gnark keeps Phase1 parameters private. Import the initial state through its
// codec, with empty proofs and no prior gnark challenge. This state can seed
// Contribute or Seal, but cannot pass as a participant's update.
func importPowers(c *mpc.SrsCommons) (*mpc.Phase1, error) {
	r, w := io.Pipe()
	defer r.Close()
	go func() {
		buf := bufio.NewWriterSize(w, 1<<20)
		var empty update.UpdateProof
		for range 3 {
			if _, err := empty.WriteTo(buf); err != nil {
				w.CloseWithError(err)
				return
			}
		}
		if _, err := c.WriteTo(buf); err != nil {
			w.CloseWithError(err)
			return
		}
		if err := buf.WriteByte(0); err != nil {
			w.CloseWithError(err)
			return
		}
		w.CloseWithError(buf.Flush())
	}()
	p := new(mpc.Phase1)
	if _, err := p.ReadFrom(bufio.NewReaderSize(r, 1<<20)); err != nil {
		return nil, err
	}
	return p, nil
}
