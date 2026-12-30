# Nitro session registration

The [V1 registration circuit](../../docs/protocol.md#registration-proof) proves one session for all policies.
The enclave keeps the signing secret. The prover receives the public key and the boot evidence.
The two public inputs are the high and low 128 bits of the session ID, in that order.

## Check the implementation

Run these commands in this directory. Use Go 1.26.8 for release builds.

```sh
go test -short -p 1 ./...
go test -p 1 ./...
go build -o nitro-prover ./cmd/prover
```

The short tests check the native Nitro parser, the circuit binding, and the proof codecs.
The second command also checks the five signatures in the circuit against recorded hardware evidence.
These recordings contain beta observations. The [test vectors](testdata/v1-vectors/README.md) use disposable keys.
Neither test qualifies a V1 deployment.

On a prover host, run the following profile check before setup.

```sh
NANOFETCH_COMPILE_REGISTRATION=1 go test -p 1 -count=1 -timeout 30m -run '^TestRegistrationCircuitProfile$' -v ./proof
```

Require 2,097,153 to 4,194,303 constraints and a domain of 4,194,304.
Check that the circuit has two public inputs and one private commitment.
The circuit checks the signed issuance time, positive uint32 TTL and exact safe expiry.
The verifier must enforce the deployment TTL cap, reconstruct the session ID and check the public key.
The commitment challenge uses Keccak-256 over proof bytes 384 through 479.
The EVM caller must reject infinity and check precompile availability.

## Prepare the ceremony

1. Freeze the reviewed source, dependencies and circuit profile.
   Run `./nitro-prover compile --out "$work/registration.r1cs"` twice in separate directories.
   Compare the circuit hash, domain and committed wire count.
2. Create `ceremony.json` in the transcript directory. Use the fields in [Transcript](release/ceremony.go).
   Copy `circuitSha256`, `domainSize` and `committedWires` from the compiler output.
   Each entry in `phase1` and `phase2` contains a local file name and its SHA-256 digest.
   Use 64 lowercase hex digits without a prefix for transcript digests and beacons.
3. For Filecoin, set `filecoin` to the file and digest of the complete [challenge](../../docs/research/backends.md#filecoin-import-test).
   Independently review the original attestations and replay the contributions.
   The importer checks both file digests and the powers used by gnark. The small sample cannot qualify.
   Without this field, the ceremony starts a fresh phase one.
4. Authenticate the current record separately before each contribution.
   Run `./nitro-prover phase1 --dir "$work" --ceremony-sha256 "$pin" --out "$work/update1"`.
   Append each update and digest to the record. Publish a fresh unpredictable `phase1Beacon` after phase one closes.
5. Repeat with `phase2`, new file names and a distinct `phase2Beacon`. Require a public contribution record and secret erasure.
   Each phase needs at least one honest participant.
6. Run `./nitro-prover finalize --dir "$work" --ceremony-sha256 "$pin" --out "$release"` with a new output directory.
   Run `release/artifacts.sh "$release" "$work" "$pin"`. Independent reviewers must reproduce the output hashes.

## Authenticate the release

Prepare the [manifest body](release/verifier-manifest.schema.json) with the reviewed deployment, setup, artifact and consumer pins.
Use lowercase hex with a `0x` prefix. Pin the exact bytes of each file, including the executable for hosted proving.
The optional raw proving key needs its own pin. The prover selects it when present.

```sh
./nitro-prover manifest --dir "$release" < body.json > "$release/manifest.json"
sha256sum "$release/manifest.json"
```

The command checks the schema, deployment ID and artifact digests. It writes canonical JSON without a newline.
The release authority must sign these bytes separately. Verify the detached signature and current trust state before installing the digest.
Supply the authenticated digest with its `0x` prefix. Mount the release read-only.
Never accept a pin from the prover request or a result response.

## Run the prover

Use a private authenticated transport. The server uses HTTP behind the transport.
Supply `NANOFETCH_PROVER_TOKEN` through the secret manager. Both endpoints require bearer authentication.

```sh
./nitro-prover serve --dir "$release" --manifest-digest "$digest" --listen 127.0.0.1:8081
```

`GET /health` reports readiness, key loading, busy state and the manifest digest.
`POST /prove` accepts one [job](cmd/prover/server.go) at a time.
Use a 64-digit lowercase hex job ID without a prefix, a positive session generation and padded standard base64 for the COSE document.
The evidence digest covers the decoded bytes. The remaining byte fields use lowercase hex with a `0x` prefix.
The scheduler must bind the job ID to its lease and generation. Discard replies from superseded jobs.
Retry a busy response with the same boot evidence. Do not log request bodies.

## Qualify a release

Use private jobs from two Nitro hosts. Keep boot evidence out of the release directory.
The offline commands check registration at issuance. The HTTP service also requires a live session.

```sh
./nitro-prover prove --dir "$release" --manifest-digest "$digest" < private-job.json > session.json
./nitro-prover verify --dir "$release" --manifest-digest "$digest" < session.json
./qualify.sh "$release" "$digest" < private-job.json
```

The benchmark reports load time, witness time, the first proof and 100 warm attempts.
Each proof time includes local verification. The independent verification time is separate.
Record peak memory, key sizes, CPU model and worker count. Repeat cold starts in new processes.
Compare available accelerator runners on the same relation and witnesses.

Before promotion, attach the independent audit and setup replay. Run the [release tests](../../docs/implementation.md#release-tests).
Replay identical bytes on both chains and in Rust, Node and the browser. Record fees, compute, transaction sizes and latency.
Rehearse rotation, interruption, history, rollback and migration. The beta consumers in this directory do not qualify V1.
