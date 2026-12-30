package release

import (
	"bufio"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"

	curve "github.com/consensys/gnark-crypto/ecc/bls12-381"
	mpc "github.com/consensys/gnark/backend/groth16/bls12-381/mpcsetup"
)

func ceremonyFile(root *os.Root, name string) (*os.File, error) {
	info, err := root.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("%s is not a regular file", name)
	}
	return root.Open(name)
}

type layoutCheck func(r io.Reader, size int64) error

// Check sizes and the digest before gnark allocates vectors. Hash the bytes it
// actually decodes as well, so an in-place change cannot replace a pinned file.
func readCeremonyFile(root *os.Root, item Contribution, dst io.ReaderFrom, check layoutCheck) error {
	f, err := ceremonyFile(root, item.File)
	if err != nil {
		return err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return err
	}
	h := sha256.New()
	r := bufio.NewReaderSize(io.TeeReader(f, h), 1<<20)
	if err := check(r, info.Size()); err != nil {
		return fmt.Errorf("%s: %w", item.File, err)
	}
	if _, err := io.Copy(io.Discard, r); err != nil {
		return err
	}
	if hex.EncodeToString(h.Sum(nil)) != item.SHA256 {
		return fmt.Errorf("%s digest mismatch", item.File)
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return err
	}
	h.Reset()
	r.Reset(io.TeeReader(f, h))
	n, err := dst.ReadFrom(r)
	if err != nil {
		return fmt.Errorf("%s: %w", item.File, err)
	}
	if n != info.Size() || hex.EncodeToString(h.Sum(nil)) != item.SHA256 {
		return fmt.Errorf("%s changed or contains trailing data", item.File)
	}
	return nil
}

func checkR1CSHeader(r io.Reader, size int64) error {
	var header [4]uint64
	if err := binary.Read(r, binary.LittleEndian, &header); err != nil {
		return err
	}
	if size <= 32 || header != [4]uint64{uint64(size - 32), 0, 16, 5} {
		return errors.New("invalid gnark v0.16.5 R1CS header")
	}
	return nil
}

const (
	g1Size        = curve.SizeOfG1AffineCompressed
	g2Size        = curve.SizeOfG2AffineCompressed
	updateSize    = g1Size + g2Size
	challengeSize = 1 + sha256.Size
)

// gnark accepts either point encoding. Only its compressed WriteTo format
// has fixed offsets for the vector lengths and the contribution challenge.
func compressedPoints(r io.Reader, count, width int) error {
	var b [g2Size]byte
	for range count {
		if _, err := io.ReadFull(r, b[:width]); err != nil {
			return err
		}
		if b[0]&0x80 == 0 {
			return errors.New("uncompressed contribution point")
		}
	}
	return nil
}

func phase1Layout(domain uint64) layoutCheck {
	return func(r io.Reader, size int64) error {
		// gnark omits the two fixed generators from SrsCommons.
		want := 3*updateSize + 8 + (4*domain-2)*g1Size + domain*g2Size + challengeSize
		if uint64(size) != want {
			return errors.New("wrong phase one contribution size")
		}
		for range 3 {
			if err := compressedPoints(r, 1, g1Size); err != nil {
				return err
			}
			if err := compressedPoints(r, 1, g2Size); err != nil {
				return err
			}
		}
		var n uint64
		if err := binary.Read(r, binary.BigEndian, &n); err != nil {
			return err
		}
		if n != domain {
			return errors.New("wrong phase one domain")
		}
		if _, err := io.CopyN(io.Discard, r, size-3*updateSize-8-challengeSize); err != nil {
			return err
		}
		return checkChallengeLength(r)
	}
}

func phase2Layout(prev *mpc.Phase2) layoutCheck {
	return func(r io.Reader, size int64) error {
		p := &prev.Parameters.G1
		lengths := [3]int{len(p.PKK), len(p.Z), len(p.SigmaCKK[0])}
		want := 2 + g1Size + 2*g2Size + 2*updateSize + challengeSize
		for _, n := range lengths {
			want += 4 + n*g1Size
		}
		if int64(want) != size {
			return errors.New("wrong phase two contribution size")
		}
		var count uint16
		if err := binary.Read(r, binary.BigEndian, &count); err != nil {
			return err
		}
		if count != 1 {
			return errors.New("expected one phase two commitment")
		}
		if err := compressedPoints(r, 1, g1Size); err != nil {
			return err
		}
		for i, n := range lengths {
			if i == 2 { // G2 delta precedes the commitment basis.
				if err := compressedPoints(r, 1, g2Size); err != nil {
					return err
				}
			}
			var length uint32
			if err := binary.Read(r, binary.BigEndian, &length); err != nil {
				return err
			}
			if int(length) != n {
				return errors.New("wrong phase two vector length")
			}
			if err := compressedPoints(r, n, g1Size); err != nil {
				return err
			}
		}
		if _, err := io.CopyN(io.Discard, r, g2Size+2*updateSize); err != nil {
			return err
		}
		return checkChallengeLength(r)
	}
}

func checkChallengeLength(r io.Reader) error {
	var n [1]byte
	if _, err := io.ReadFull(r, n[:]); err != nil {
		return err
	}
	if n[0] != sha256.Size {
		return errors.New("missing contribution challenge")
	}
	return nil
}

func writeCeremonyFile(path string, write func(io.Writer) (int64, error)) error {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0644)
	if err != nil {
		return err
	}
	w := bufio.NewWriterSize(f, 1<<20)
	_, err = write(w)
	if err := errors.Join(err, w.Flush(), f.Close()); err != nil {
		os.Remove(path)
		return err
	}
	return nil
}

func copyCircuit(root *os.Root, pin, dir string) error {
	const name = "registration.r1cs"
	in, err := ceremonyFile(root, name)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.Create(filepath.Join(dir, name))
	if err != nil {
		return err
	}
	h := sha256.New()
	_, err = io.Copy(io.MultiWriter(out, h), in)
	if err := errors.Join(err, out.Close()); err != nil {
		return err
	}
	if hex.EncodeToString(h.Sum(nil)) != pin {
		return errors.New("registration circuit changed during setup")
	}
	return nil
}
