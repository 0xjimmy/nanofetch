# Build and check Nitro observation proofs

The EC2 parent uses Barretenberg to prove Nitro observations outside the measured enclave. The native verifier checks the proofs and the original Nitro attestation. [Proof format and limits](../../docs/nitro-proof.md)

## Prepare a proof release

Use x86-64 Linux with Go 1.26 or later, Noir 1.0.0 (`nargo` and `noir-execute`), and Barretenberg 6.0.0 (`bb`). The script also uses Git, jq, and GNU coreutils. Barretenberg can download the BN254 reference string when its local cache is empty.

From the repository root, run either:

```sh
# Fetch a pinned prebuilt proof release (when trust.proofRelease.url is configured), or
pnpm nf proof fetch

# Build natively on x86-64 Linux (requires nargo 1.0.0, bb 6.0.0, noir-execute 1.0.0), or
packages/circuits/prepare.sh

# Build cross-platform (including macOS / ARM64) inside Docker (linux/amd64):
pnpm nf proof build --docker
```

For standalone container verification outside AWS Lambda, build [`Dockerfile.verifier`](Dockerfile.verifier). See [Self-Hosting Guide](../../docs/self-hosting.md) and [Operations Runbooks](../../docs/operations.md) for VK rotation and release publishing via `.github/workflows/release-proofs.yml`.

The script checks the tool versions and Noir dependency commits. It tests and compiles both circuits. It writes the ACIR files, verification keys, Solidity verifier sources, tool binaries, profile, and `SHA256SUMS` to `packages/circuits/target/release`. Pass an absolute path to write to a different new directory. Do not commit the generated files.

Distribute the release through a trusted channel. Give the consumer the two SHA-256 verification key pins and the approved enclave measurements through that channel. Do not get the pins from the proof response. The enclave measurements are not part of the proof release.

## Prove the saved Nitro fixture

From `packages/circuits`, run:

```sh
nargo test --workspace
go test -race ./...
go test -tags barretenberg -v -count=1 ./cmd/nitro-proof
```

The tagged test uses the prepared release to prove the [saved AWS Nitro observation](../tee/verify/testdata/nitro-v2.json) and all four certificate links. It checks full and cached-chain verification, ABI output, and rejection of changed proofs, public inputs, and witness data. To use a different release, set `NANOFETCH_PROOF_RELEASE` to its absolute path.

## Check a disposable AWS stage

Set up the AWS CLI and SST as described in the [TEE guide](../tee/README.md#run-the-checks). From the repository root, run:

```sh
pnpm --dir packages/tee nitro test-zk
```

The test starts a new `c6i.2xlarge` by default. It restarts the enclave, compares its measurements with the approved release, and installs the proof release. It verifies a cold proof with four certificate links, then verifies a fresh observation with the saved links and inline CA bytes. It removes the stage, checks the teardown, and verifies both ZK responses in historical mode.

Both `nitro up` and `nitro test-zk` use a six-minute live age limit by default. Set `NANOFETCH_PROOF_MAX_AGE_MS` to a positive integer to change the parent limit. The prover still has a five-minute deadline, and the consumer can enforce a lower maximum age.

The command prints the run directory under `.tmp/aws-e2e/`. Keep the `zk` directory to replay the saved proof and cache with `packages/tee/scripts/verify-zk.sh <absolute-zk-dir> historical` or `historical-cached`. Replay uses local evidence, tools, and key pins. It does not contact the Nitro parent or AWS.

To start a persistent proof parent, set `NANOFETCH_PROOF_RELEASE` to the absolute release path and run `pnpm --dir packages/tee nitro up <fresh-stage>`. Use `nitro destroy <stage>` with the same package command to remove that stage.
