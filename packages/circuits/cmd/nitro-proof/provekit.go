package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/0xjimmy/nanofetch/packages/circuits/evm"
	"github.com/0xjimmy/nanofetch/packages/circuits/internal/nitro"
	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
	"github.com/0xjimmy/nanofetch/packages/tee/verifier"
)

type selector struct {
	Offsets []int  `json:"offsets"`
	SHA256  string `json:"sha256"`
}

type profile struct {
	ID       string            `json:"id"`
	Keys     map[string]string `json:"keys"`
	Selector selector          `json:"selector"`
}

func loadProfile(dir, pin string) (*profile, error) {
	if _, err := protocol.ParseHex32(pin, "release-sha256"); err != nil {
		return nil, err
	}
	data, err := protocol.ReadFileBounded(filepath.Join(dir, "profile.json"), 16<<10)
	if err != nil {
		return nil, err
	}
	if fmt.Sprintf("%x", sha256.Sum256(data)) != pin {
		return nil, fmt.Errorf("proof release digest differs from trusted pin")
	}
	var p profile
	if err := json.Unmarshal(data, &p); err != nil {
		return nil, err
	}
	if p.ID != profileID || len(p.Selector.Offsets) != 3 {
		return nil, fmt.Errorf("unsupported proof profile or incomplete leaf selector")
	}
	if _, err := protocol.ParseHex32(p.Selector.SHA256, "selector"); err != nil {
		return nil, err
	}
	for _, name := range []string{"observation", "chain", "leaf-feed"} {
		if _, err := protocol.ParseHex32(p.Keys[name], name); err != nil {
			return nil, err
		}
	}
	return &p, nil
}

// The generator masks the signed timestamp, user_data and nonce at these offsets.
// Every other signed byte, the leaf key, root and fixed feed bytes must match.
func (s selector) circuit(evidence protocol.ObserveSuccess) (string, error) {
	parts, err := verifier.ExtractNitroParts(evidence.AttestationDoc)
	if err != nil {
		return "", err
	}
	payload := evidence.CanonicalPayload
	if len(payload) < 181 || int(binary.BigEndian.Uint16(payload[179:181])) != len(payload)-181 {
		return "observation", nil
	}
	message := append([]byte(nil), parts.SignedMessage...)
	for i, size := range []int{8, 32, 32} {
		start := s.Offsets[i]
		if start < 0 || start > len(message)-size {
			return "observation", nil
		}
		clear(message[start : start+size])
	}
	h := sha256.New()
	for _, data := range [][]byte{parts.RootHash[:], parts.LeafX[:], parts.LeafY[:], payload[:130], payload[179:181], message} {
		h.Write(data)
	}
	if hex.EncodeToString(h.Sum(nil)) == s.SHA256 {
		return "leaf-feed", nil
	}
	return "observation", nil
}

type backend struct {
	release, socket string
}

func (b backend) verify(ctx context.Context, circuit, proof string, expected []string) error {
	inputs := proof + ".inputs"
	if err := os.WriteFile(inputs, []byte(strings.Join(expected, "\n")+"\n"), 0600); err != nil {
		return err
	}
	cmd := exec.CommandContext(ctx, filepath.Join(b.release, "verify-proof"), filepath.Join(b.release, circuit+".pkv"), proof, inputs)
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("verify %s: %w", circuit, err)
	}
	return nil
}

func (b backend) submit(ctx context.Context, circuit, witness, output string) error {
	if b.socket == "" {
		cmd := exec.CommandContext(ctx, filepath.Join(b.release, "prove-worker"), "--once", filepath.Join(b.release, circuit+".pkp"), witness, output)
		cmd.Stderr = os.Stderr
		return cmd.Run()
	}
	conn, err := (&net.Dialer{}).DialContext(ctx, "unix", b.socket)
	if err != nil {
		return err
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	if err := json.NewEncoder(conn).Encode(map[string]string{"circuit": circuit, "witness": witness, "output": output}); err != nil {
		return err
	}
	var reply struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
	}
	if err := json.NewDecoder(io.LimitReader(conn, 16384)).Decode(&reply); err != nil {
		return err
	}
	if !reply.OK {
		return fmt.Errorf("prove %s: %s", circuit, reply.Error)
	}
	return nil
}

func (b backend) prove(ctx context.Context, dir, name, circuit string, witness []byte, expected []string) ([]byte, time.Duration, error) {
	started := time.Now()
	input := filepath.Join(dir, name+".toml")
	output := filepath.Join(dir, name+".json")
	if err := os.WriteFile(input, witness, 0600); err != nil {
		return nil, 0, err
	}
	if err := b.submit(ctx, circuit, input, output); err != nil {
		return nil, 0, err
	}
	proof, err := protocol.ReadFileBounded(output, proofLimit)
	if err != nil {
		return nil, 0, err
	}
	if err := b.verify(ctx, circuit, output, expected); err != nil {
		return nil, 0, err
	}
	return proof, time.Since(started), nil
}

// Recheck locally stored bytes before sending them to a consumer that needs the link.
func (b backend) chainProof(ctx context.Context, dir string, index int, cache, chainPin string, link evm.ChainLinkStatement) ([]byte, bool, error) {
	name := fmt.Sprintf("chain-%d", index)
	expected := nitro.Decimal(link.Inputs[:])
	entry := hex.EncodeToString(link.Link.OutStateHash[:]) + ".proof"
	prepared := filepath.Join(b.release, "prepared-chain", chainPin)
	for _, source := range []string{cache, prepared} {
		if source == "" {
			continue
		}
		cached, err := protocol.ReadFileBounded(filepath.Join(source, entry), proofLimit)
		if err != nil {
			continue
		}
		input := filepath.Join(dir, name+"-cached.json")
		if err := os.WriteFile(input, cached, 0600); err != nil {
			return nil, false, err
		}
		if b.verify(ctx, "chain", input, expected) != nil {
			continue
		}
		if cache != "" && source != cache {
			if err := saveCachedProof(cache, entry, cached); err != nil {
				return nil, false, err
			}
		}
		return cached, true, nil
	}
	var witness bytes.Buffer
	if err := nitro.WriteChainLinkWitness(&witness, link); err != nil {
		return nil, false, err
	}
	proof, _, err := b.prove(ctx, dir, name, "chain", witness.Bytes(), expected)
	if err == nil && cache != "" {
		err = saveCachedProof(cache, entry, proof)
	}
	return proof, false, err
}

// Publish a complete verified proof in one rename, including on concurrent cache fills.
func saveCachedProof(dir, name string, proof []byte) error {
	file, err := os.CreateTemp(dir, ".proof-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, err = file.Write(proof)
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(file.Name(), filepath.Join(dir, name))
}
