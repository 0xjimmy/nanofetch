package proof_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/0xjimmy/nanofetch/packages/circuits/compact"
	"github.com/0xjimmy/nanofetch/packages/circuits/proof"
	"github.com/0xjimmy/nanofetch/packages/circuits/statement"
	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
	"github.com/0xjimmy/nanofetch/packages/tee/verifier"
)

func writeHardwareFixture(t *testing.T, dir string, e statement.Envelope, rawPolicy []byte, policy, feed, digest [32]byte, serialized, contract, compact []byte) {
	t.Helper()
	envelope, err := json.Marshal(e)
	if err != nil {
		t.Fatal(err)
	}
	data := binary.BigEndian.AppendUint64(nil, e.ValidFrom)
	data = binary.BigEndian.AppendUint64(data, e.ValidUntil)
	data = append(data, e.Payload...)
	data = append(data, e.Proof...)
	for name, contents := range map[string][]byte{"Verifier.sol": contract, "compact.key": compact, "observation.vk": serialized, "input.bin": data, "digest.bin": digest[:], "envelope.json": envelope, "pins.bin": append(policy[:], feed[:]...), "policy.json": rawPolicy} {
		if err = os.WriteFile(filepath.Join(dir, name), contents, 0644); err != nil {
			t.Fatal(err)
		}
	}
}

func TestArchivedHardwareProof(t *testing.T) {
	read := func(path string) []byte {
		t.Helper()
		b, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	hash := func(hex string) [32]byte {
		t.Helper()
		b, err := protocol.ParseHex32(hex, "test pin")
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	vk := read("testdata/verification-key.bin")
	pin := hash("8f67f8fca60031bc1fa28ca3f0e5853b0ddddf3736aa95bea4549cbd805f5783")
	key, err := proof.LoadKey(vk, pin)
	if err != nil {
		t.Fatal(err)
	}
	envelope, err := statement.ParseEnvelope(read("testdata/envelope.json"))
	if err != nil {
		t.Fatal(err)
	}
	measurements, err := verifier.LoadMeasurements("../../tee/measurements.json")
	if err != nil {
		t.Fatal(err)
	}
	opts := verifier.VerifyOptions{
		RawPolicyJSON:  read("../../policies/feeds/hyperliquid-perp-btc-mark.json"),
		ExpectedPCRs:   measurements,
		ExpectedCaHash: hash("e356a5219f234da64b8589947e3a6f1ed9fc0906358c8d354d804bf3c0ff2f12"),
		Challenge:      hash("39c13fc2ccace33f86ce3d808dc8756cfb34ba032ea368cca32f403d1351308d"),
		Historical:     true,
	}
	observation, err := key.Verify(envelope, opts)
	if err != nil {
		t.Fatal(err)
	}
	if !observation.Verified || observation.ObservedAtMs != 1796434290163 {
		t.Fatal("unexpected archived observation")
	}
	_, root, err := protocol.ParseAWSNitroRoot()
	if err != nil {
		t.Fatal(err)
	}
	policy := verifier.UnifiedPolicyHash(protocol.ProtocolVersion, root, measurements, opts.ExpectedCaHash, hash(observation.PolicyHash), hash(observation.RequestHash))
	feed := hash(observation.FeedID)
	digest, err := statement.Digest(policy, feed, envelope.Payload, envelope.ValidFrom, envelope.ValidUntil)
	if err != nil {
		t.Fatal(err)
	}
	var contract, compactKey bytes.Buffer
	if err = key.Export(&contract, &compactKey); err != nil {
		t.Fatal(err)
	}
	browser, err := compact.Load(compactKey.Bytes(), sha256.Sum256(compactKey.Bytes()))
	if err != nil || !browser.Verify(envelope.Proof, digest) {
		t.Fatalf("compact verification failed: %v", err)
	}
	if dir := os.Getenv("NANOFETCH_ARCHIVED_TEST_DIR"); dir != "" {
		writeHardwareFixture(t, dir, envelope, opts.RawPolicyJSON, policy, feed, digest, vk, contract.Bytes(), compactKey.Bytes())
	}
	envelope.Payload[len(envelope.Payload)-1] ^= 1
	if _, err = key.Verify(envelope, opts); err == nil {
		t.Fatal("accepted changed result")
	}
	envelope.Payload[len(envelope.Payload)-1] ^= 1
	envelope.Proof[0] ^= 1
	if _, err = key.Verify(envelope, opts); err == nil {
		t.Fatal("accepted changed proof")
	}
}
