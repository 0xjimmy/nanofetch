# Observation proof format

The evidence kind is `zk-nitro-v3`. The profile is `nitro-direct-gnark-groth16-bn254-1`. The JSON envelope contains exactly six fields.

| Field | Encoding |
| --- | --- |
| evidenceKind, profileId | The two identifiers above |
| publicPayload | Standard padded base64 |
| chainValidFromMs, chainValidUntilMs | Positive decimal strings without leading zeros. Both endpoints are inclusive. |
| proof | Standard base64 of 384 bytes |

Use big-endian integers. The typed result follows the output schema in the trusted policy. The challenge is a nonzero 32-byte value. For a fetch-time policy, the source-time flag and timestamp are zero. For an event-time policy, the flag is one and the timestamp is positive.

```text
publicPayload = startedAtMs:u64 || observedAtMs:u64 || hasSourceTime:u8 ||
                sourceTimestampMs:u64 || challenge:bytes32 || resultLen:u16 || result
unifiedPolicy = SHA256("nanofetch:policy:v2" || enclaveVersion:u16 || rootDerHash ||
                       PCR0 || PCR1 || PCR2 || caHash || feedPolicyHash || requestHash)
resultHash = SHA256("nanofetch:result:v3" || publicPayload)
statementHash = SHA256("nanofetch:stmt:v3" || unifiedPolicy || feedId || resultHash ||
                       chainValidFromMs:u64 || chainValidUntilMs:u64)
publicInputs = [BE128(statementHash[0:16]), BE128(statementHash[16:32])]
```

Each PCR is 48 bytes. Hashes and the feed ID are 32 bytes. The enclave version is 2. Nitro signs the digest of the enclave's canonical bytes. The signed Nitro timestamp supplies the observation time. The envelope carries the intersection of the five certificate validity intervals. [Fetch-time and event-time vectors](../packages/circuits/statement/testdata/vectors.json)

The proof concatenates A (64 bytes), B (128), C (64), one commitment (64) and its proof of knowledge (64). Coordinates use the EIP-197 uncompressed representation. The commitment scalar uses Keccak-256 reduced modulo the BN254 scalar order. This profile permits one private commitment and two public inputs. The key loader rejects a different transcript. The consumer checks both pairings, the trusted policy and its own use conditions.

The circuit accepts at most 4,591 signed message bytes, 1,024 bytes per certificate, 896 bytes per certificate body and 384 enclave payload bytes. It accepts the AWS document and certificate profiles in the hardware fixtures. A change to the supported certificate structure can require a new circuit and verification key.

## Qualification commands

Set `NANOFETCH_HARDWARE_TEST_DIR` to an empty directory when running the Go qualification test. It exports the public proof of the archived request, public key, policy and the two consumer inputs. The qualification log prints the expected key digest. Keep test keys separate from release pins.

Run the following commands from the repository root. Use Python with web3 8.0.0, eth-tester 0.14.0b1, py-evm 0.12.1b1 and solders 0.29.0. The chain tests set the VM clock to the signed time and restore the challenge that was pending for the archived request. Both send the update and then submit it a second time to check replay rejection.

```sh
packages/circuits/consumers/solana/build.sh "$TEST_DIR/consumer.so"
python packages/circuits/consumers/test/evm.py "$TEST_DIR"
python packages/circuits/consumers/test/solana.py "$TEST_DIR" "$TEST_DIR/consumer.so"
node packages/service/scripts/qualify-browser.ts "$TEST_DIR" "$WASM_DIR" "$TEST_VK_SHA256"
```

Set `SOLC` to the Solidity 0.8.30 executable. The WASM directory contains `verify.wasm` and `wasm_exec.js` from the Go build. Open the local browser test at `http://localhost:18142`. It uses the application verifier, a Web Worker, a compressed transfer and 100 warm checks.
