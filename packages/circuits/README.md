# Beta observation circuit

NanoFetch uses a separate [session registration circuit](../../docs/protocol.md#registration-proof).

The Go circuit checks the Nitro document, certificate chain, enclave payload and public statement. The witness builder reads raw Nitro evidence. The verifier reads a proof envelope, independent pins and an expected challenge.

Run these commands in this directory.

```sh
go test ./...
go test -v -tags qualification -timeout 115m ./proof
go run ./cmd/nitro-proof compile observation.r1cs
```

From the repository root, run `pnpm proof:qualify` on a Linux build machine before submitting a circuit change. It proves all six saved hardware observations and writes the public test files under `.tmp/`. It loads the published parameters when the variant has release pins. For an unpublished circuit it creates a disposable key.

To verify the saved hardware proof with the native, compact, EVM and Solana verifiers in GitHub Actions, trigger the `CI` workflow manually (`workflow_dispatch` with `run_proof_verification=true`), or run the local qualification commands above. For a circuit update, copy the new `circuit.sha256`, `envelope.json` and public `observation.vk` into `proof/testdata/`. Name the public key `verification-key.bin` and update the test key digest in `TestArchivedHardwareProof`. Review the qualification log and the changed pins together.

The resident worker loads the reviewed R1CS and proving key from an authenticated release. It listens on a private Unix socket. The release manifest pins the Go toolchain, the circuit, the setup transcript, the keys and the consumer artifacts.

```sh
nitro-proof export observation.vk "$VK_SHA256" exported
nitro-proof verify --vk observation.vk --vk-sha256 "$VK_SHA256" \
  --policy "$POLICY" --ca-hash "$CA_SHA256" --measurements "$MEASUREMENTS" \
  --challenge "$CHALLENGE" --historical < observation.json
```

The export command writes the Solidity verifier and the compact key for the Rust and browser consumers. The price consumers accept a policy with one unsigned 128-bit output. An authorized caller issues a challenge. A successful update consumes it and records the latest effective timestamp.

The production release requires independent participants in a circuit-specific setup. The repository has no production manifest or VK pin. The local transcript test uses a small circuit to test the consumer encoding and pairing checks.

Run `nitro-proof finalize TRANSCRIPT_DIR RECORD_SHA256 NEW_DIRECTORY` to verify a ceremony. The input directory contains `observation.r1cs`, `ceremony.json` and the public contribution files. Phase 1 can either bootstrap directly from a pinned BN254 Perpetual Powers of Tau file (`"ptau": { "file": "ppot_0080_23.ptau", "sha256": "..." }`, domain $2^{23}$) or supply a custom `phase1` array plus `phase1Beacon`. Phase 2 always requires a circuit-specific `phase2` contribution list and a distinct 32-byte `phase2Beacon`. Use `nitro-proof phase2-contribute observation.r1cs ppot_0080_23.ptau "$PTAU_SHA256" phase2_0001 [prev_phase2]` to generate each Phase 2 contribution. Review the inputs, the identities of independent contributors and the publication time of each beacon before pinning the record. The command derives parameters only after verifying the `.ptau` pairings and contributions against the circuit.

Run `release/artifacts.sh FINALIZED_DIR TRANSCRIPT_DIR CEREMONY_SHA256` from this directory on Linux. Set `SOLC` to the path of Solidity 0.8.30. Set `SOLANA_PLATFORM_TOOLS` to the extracted Solana platform tools v1.58 directory. The script builds the Go binaries, WASM runtime, Solidity deployment bytecode and Rust program. It writes a candidate manifest and prints its digest and the VK digest. Compare both with the results from an independent build. Serve the files over HTTPS and pin the digests in the variant configuration after review.

For constraint attribution, run `nitro-proof compile observation.r1cs constraints.pprof` and `go tool pprof -top -cum constraints.pprof`. The qualification log includes solver and proof time. To check published parameters, set `NANOFETCH_QUALIFICATION_RELEASE` and `NANOFETCH_MANIFEST_SHA256` before running the qualification test. It compares the current compiled circuit with the reviewed digest.

## Time live proofs on a development host

Build the test worker on Linux. Start it on the EC2 parent with the measured enclave running. Supply a new private directory. The worker prints its disposable VK digest and listens on `worker.sock` in that directory.

```sh
cd packages/circuits
CGO_ENABLED=0 GOTOOLCHAIN=go1.26.8 go test -trimpath -c -tags qualification -o /tmp/nf-test-worker ./cmd/nitro-proof
NANOFETCH_LIVE_TEST_DIR=/tmp/nf-live GOMAXPROCS=14 /tmp/nf-test-worker -test.run '^TestLiveWorker$' -test.v -test.timeout 0
```

Point the parent at the test socket and its approved enclave measurements. Give the independent development verifier the public VK and its digest. On the client, set `NANOFETCH_PROVER_URL`, `NANOFETCH_VERIFIER_URL` and `NANOFETCH_VERIFIER_TOKEN`. Set `NANOFETCH_PROVER_TOKEN` if the parent requires it. Use HTTPS or forward both services to loopback.

Run `pnpm proof:bench --count 100` from the repository root. Each request uses a fresh challenge and the configured default feed. The command reports the first request separately, all warm samples, p50, p95 and peak worker RSS. It leaves the host running. The published release uses the ceremony parameters and the normal authenticated worker.
