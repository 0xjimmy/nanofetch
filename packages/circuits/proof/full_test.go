//go:build qualification

package proof_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	compactvk "github.com/0xjimmy/nanofetch/packages/circuits/compact"
	"github.com/0xjimmy/nanofetch/packages/circuits/proof"
	"github.com/0xjimmy/nanofetch/packages/circuits/relation"
	"github.com/0xjimmy/nanofetch/packages/circuits/release"
	"github.com/0xjimmy/nanofetch/packages/circuits/statement"
	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
	"github.com/0xjimmy/nanofetch/packages/tee/verifier"
	"github.com/consensys/gnark-crypto/ecc"
	g16 "github.com/consensys/gnark/backend/groth16/bn254"
	"github.com/consensys/gnark/constraint"
	cs "github.com/consensys/gnark/constraint/bn254"
	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/frontend/cs/r1cs"
	"github.com/consensys/gnark/logger"
	"github.com/rs/zerolog"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// One key covers every operator and feed. Export only public verification artifacts.
func TestFullProof(t *testing.T) {
	previous := logger.Logger()
	logger.Set(zerolog.New(os.Stderr).With().Timestamp().Logger())
	defer logger.Set(previous)
	start := time.Now()
	system, err := frontend.Compile(ecc.BN254.ScalarField(), r1cs.NewBuilder, &relation.Circuit{}, frontend.WithCapacity(7500000))
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("compile=%s constraints=%d commitments=%d", time.Since(start), system.GetNbConstraints(), len(system.GetCommitments().(constraint.Groth16Commitments)))
	var pk *g16.ProvingKey
	var serialized bytes.Buffer
	if dir := os.Getenv("NANOFETCH_QUALIFICATION_RELEASE"); dir != "" {
		var raw []byte
		pk, raw, err = release.MatchCompiledCircuit(dir, os.Getenv("NANOFETCH_MANIFEST_SHA256"), system.(*cs.R1CS))
		if err != nil {
			t.Fatal(err)
		}
		serialized.Write(raw)
	} else {
		pk = new(g16.ProvingKey)
		var vk g16.VerifyingKey
		if err := g16.Setup(system.(*cs.R1CS), pk, &vk); err != nil {
			t.Fatal(err)
		}
		if _, err = vk.WriteTo(&serialized); err != nil {
			t.Fatal(err)
		}
	}
	key, err := proof.LoadKey(serialized.Bytes(), sha256.Sum256(serialized.Bytes()))
	if err != nil {
		t.Fatal(err)
	}
	var contract, compact bytes.Buffer
	if err = key.Export(&contract, &compact); err != nil {
		t.Fatal(err)
	}
	browser, err := compactvk.Load(compact.Bytes(), sha256.Sum256(compact.Bytes()))
	if err != nil {
		t.Fatal(err)
	}
	paths, err := filepath.Glob("../witness/testdata/*.json")
	if err != nil {
		t.Fatal(err)
	}
	paths = append(paths, "../../tee/verify/testdata/nitro-v2.json")
	policies, err := filepath.Glob("../../policies/feeds/*.json")
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range paths {
		t.Run(filepath.Base(path), func(t *testing.T) {
			b, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			var raw protocol.ObserveSuccess
			if err = json.Unmarshal(b, &raw); err != nil {
				t.Fatal(err)
			}
			root, _, err := protocol.ParseAWSNitroRoot()
			if err != nil {
				t.Fatal(err)
			}
			att, err := protocol.VerifyAttestationDoc(raw.AttestationDoc, root)
			if err != nil {
				t.Fatal(err)
			}
			var rawPolicy []byte
			for _, f := range policies {
				p, err := os.ReadFile(f)
				if err != nil {
					t.Fatal(err)
				}
				_, hash, err := protocol.LoadAndHashPolicy(p)
				if err != nil {
					t.Fatal(err)
				}
				if bytes.Equal(hash[:], raw.CanonicalPayload[34:66]) {
					rawPolicy = p
					break
				}
			}
			if rawPolicy == nil {
				t.Fatal("missing fixture policy")
			}
			opts := verifier.VerifyOptions{RawPolicyJSON: rawPolicy, ExpectedPCRs: att.PCRs, ExpectedCaHash: [32]byte(raw.CanonicalPayload[98:130]), Challenge: [32]byte(raw.CanonicalPayload[147:179]), Historical: true}
			before := time.Now()
			e, err := proof.Prove(system.(*cs.R1CS), pk, raw)
			if err != nil {
				t.Fatal(err)
			}
			t.Logf("prove=%s bytes=%d time=%d", time.Since(before), len(e.Proof), binary.BigEndian.Uint64(e.Payload[8:]))
			summary, err := key.Verify(*e, opts)
			if err != nil || !summary.Verified {
				t.Fatal(err)
			}
			_, rootHash, _ := protocol.ParseAWSNitroRoot()
			policy := verifier.UnifiedPolicyHash(protocol.ProtocolVersion, rootHash, opts.ExpectedPCRs, opts.ExpectedCaHash, [32]byte(raw.CanonicalPayload[34:66]), [32]byte(raw.CanonicalPayload[66:98]))
			feed := [32]byte(raw.CanonicalPayload[2:34])
			digest, err := statement.Digest(policy, feed, e.Payload, e.ValidFrom, e.ValidUntil)
			if err != nil || !browser.Verify(e.Proof, digest) {
				t.Fatalf("compact verification: %v", err)
			}
			if dir := os.Getenv("NANOFETCH_HARDWARE_TEST_DIR"); dir != "" && filepath.Base(path) == "nitro-v2.json" {
				envelope, err := json.Marshal(e)
				if err != nil {
					t.Fatal(err)
				}
				data := binary.BigEndian.AppendUint64(nil, e.ValidFrom)
				data = binary.BigEndian.AppendUint64(data, e.ValidUntil)
				data = append(data, e.Payload...)
				data = append(data, e.Proof...)
				for name, contents := range map[string][]byte{"Verifier.sol": contract.Bytes(), "compact.key": compact.Bytes(), "observation.vk": serialized.Bytes(), "input.bin": data, "digest.bin": digest[:], "envelope.json": envelope, "pins.bin": append(policy[:], feed[:]...), "policy.json": rawPolicy} {
					if err = os.WriteFile(filepath.Join(dir, name), contents, 0644); err != nil {
						t.Fatal(err)
					}
				}
				t.Logf("qualification VK sha256=%x", sha256.Sum256(serialized.Bytes()))
			}
			e.Proof[0] ^= 1
			if _, err = key.Verify(*e, opts); err == nil {
				t.Fatal("accepted changed proof")
			}
		})
	}
}
