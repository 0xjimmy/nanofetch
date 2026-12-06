# Prove and verify an observation

The Go circuit checks the Nitro document, certificate chain, enclave payload and public statement. The witness builder reads raw Nitro evidence. The verifier reads a proof envelope, independent pins and an expected challenge. [Wire format](../../docs/nitro-proof.md)

Run these commands in this directory.

```sh
go test ./...
go test -v -tags qualification -timeout 115m ./proof
go run ./cmd/nitro-proof compile observation.r1cs
```

The qualification test compiles the relation, creates disposable parameters, proves the saved hardware observations and checks each proof. The resident worker loads the reviewed R1CS and proving key from an authenticated release. It listens on a private Unix socket. The release manifest pins the Go toolchain, the circuit, the setup transcript, the keys and the consumer artifacts.

```sh
nitro-proof export observation.vk "$VK_SHA256" exported
nitro-proof verify --vk observation.vk --vk-sha256 "$VK_SHA256" \
  --policy "$POLICY" --ca-hash "$CA_SHA256" --measurements "$MEASUREMENTS" \
  --challenge "$CHALLENGE" --historical < observation.json
```

The export command writes the Solidity verifier and the compact key for the Rust and browser consumers. The price consumers accept a policy with one unsigned 128-bit output. An authorized caller issues a challenge. A successful update consumes it and records the latest effective timestamp.

The production release requires independent participants in a circuit-specific setup. The repository has no production manifest or VK pin. The local transcript test uses a small circuit to test the consumer encoding and pairing checks.

Run `nitro-proof finalize TRANSCRIPT_DIR RECORD_SHA256 NEW_DIRECTORY` to verify a ceremony. The input directory contains `observation.r1cs`, `ceremony.json` and the public contribution files. The JSON record contains `circuitSha256`, two distinct 32-byte hex beacons (`phase1Beacon` and `phase2Beacon`), and ordered `phase1` and `phase2` arrays. Each entry names a local file and its SHA-256 digest with the keys `file` and `sha256`. Review the inputs, the identities of independent contributors and the publication time of each beacon before pinning the record. The command derives parameters only after verifying the contributions against the circuit.

Run `release/artifacts.sh FINALIZED_DIR TRANSCRIPT_DIR CEREMONY_SHA256` from this directory on Linux. Set `SOLC` to the path of Solidity 0.8.30. Set `SOLANA_PLATFORM_TOOLS` to the extracted Solana platform tools v1.58 directory. The script builds the Go binaries, WASM runtime, Solidity deployment bytecode and Rust program. It writes a candidate manifest and prints its digest and the VK digest. Compare both with the results from an independent build. Serve the files over HTTPS and pin the digests in the variant configuration after review.

For constraint attribution, run `nitro-proof compile observation.r1cs constraints.pprof` and `go tool pprof -top -cum constraints.pprof`. The qualification log includes solver and proof time. To check published parameters, set `NANOFETCH_QUALIFICATION_RELEASE` and `NANOFETCH_MANIFEST_SHA256` before running the qualification test. It compares the current compiled circuit with the reviewed digest.
