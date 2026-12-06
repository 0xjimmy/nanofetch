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

## Measurements on 6 December 2026

One disposable VK verified six hardware observations from Sydney and Virginia. The Go circuit compiled in 57.29 s with 7,916,935 constraints, two public inputs and one private commitment. Each proof was 384 bytes. The GitHub runner took 40.39–41.80 s per proof. Peak RSS for the whole compile, setup and six-proof test was 9,595,952 KiB. The constraint evaluator also rejected 25 changed witnesses. A local enclave build matched the three pinned PCRs. [Full fixture run](https://github.com/0xjimmy/nanofetch/actions/runs/47612817391)

An AMD `c8a.4xlarge` Spot host in `us-east-1c` ran the approved enclave with two cores and 512 MiB. The parent used the remaining 14 cores. It proved live Hyperliquid BTC mark-price requests with a fresh challenge for every request. A second native process verified each public envelope against the test VK, approved image, CA, feed and challenge.

| Warm measurement, 100 sequential requests | p50 | p95 |
| --- | ---: | ---: |
| Enclave fetch and attestation | 0.327 s | 0.513 s |
| Proof generation | 6.620 s | 6.778 s |
| Parent proof delivery, including its verification | 6.622 s | 6.780 s |
| Request through independent verification on the host | 6.988 s | 7.242 s |

The run excluded the first ten requests and all circuit build work from the warm interval. The first request took 7.276 s for proof delivery during a separate circuit build. The development worker took 190.66 s to compile and set up a disposable key. Peak worker RSS including setup was 17,138,532 KiB. The 100-request proof p95 met the seven-second ceiling. These results use a disposable key. The production cold-start measurement requires the published parameters. [Per-request timings](measurements/ec2-2026-12-06.csv)

The following tests used the same Hyperliquid mark-price proof. The native verifier also ran in a clean Linux container with networking disabled. Its inputs were the envelope, policy, expected challenge, trust pins and clock. It rejected a changed proof.

| Consumer | Result |
| --- | --- |
| EVM, local Prague VM | 390,988 gas for the mined update. Execution used 361,824 gas. The 676-byte calldata and transaction base cost used 29,164 gas. The consumer runtime was 3,319 bytes and the verifier runtime was 5,670 bytes. |
| Solana, LiteSVM | 754 bytes for the signed v0 transaction. The update used 140,674 compute units. |
| Browser, Linux Chrome 158 on Intel Core i7-9700F | Loopback download 19.1 ms, initialization 76.1 ms, first verification 15.7 ms. The 100 warm verifications took 12.4 ms at p50 and 26.2 ms at p95. |
| Browser assets | 979,974 bytes transferred with gzip and 3,416,548 bytes decoded, including the worker, test manifest and key. Cross-origin isolation was off. |

Both chains rejected five malformed points and a repeated update. The browser rejected five malformed points and a changed public result. These tests used a recorded outstanding challenge on each chain. A separate disposable transcript exercised challenge issuance and consumption.

| Tested artifact | SHA-256 |
| --- | --- |
| Disposable native VK | `8f67f8fca60031bc1fa28ca3f0e5853b0ddddf3736aa95bea4549cbd805f5783` |
| Disposable compact key | `ede215930bcdb615daea7e83de86d4dba1b6264be4502610539abbbab9e1d281` |
| Test envelope | `9956edd801e994eff5772ab613b528f35885e145de95439fbe1427f43dd7f6c3` |
| Browser WASM | `03d302a1203bbd880d658c9cd7135e2aefed66d4285b11192c6d1d17f7125414` |
| Rust program | `696ee30e0692b37656bd8a9c65d8474ea1a242fbd60c56927ffd351feaaf24d3` |

AWS reported USD 0.2564/hour for Linux on `c8a.4xlarge` Spot in `us-east-1c` at 03:00 UTC. At that rate, 24 active hours cost USD 6.15 for compute. The 30 GiB gp3 volume costs about USD 2.40/month at USD 0.08/GiB-month. EC2 releases the automatically assigned public address on stop. At that quote, the mean measured 6.977 s per verified request costs about USD 0.50 in busy compute per 1,000 requests. Storage, network, public IPv4, idle time and setup are separate. Intermittent-use cost needs stopped-host measurements. [EBS rates](https://aws.amazon.com/ebs/general-purpose/) · [EC2 address lifecycle](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/how-ec2-instance-stop-start-works.html)

Release gates remain open for independent constraint review, the public ceremony, production artifact pins and temporary-stage qualification. The production-parameter stage test must cover warm proofs, five wakes, interruption, capacity failure, teardown, two operators, a payment or quota retry, and an archive read with the host stopped. Production EVM and Solana deployments and production-key browser measurements also remain open.
