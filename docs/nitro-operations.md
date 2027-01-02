# Check a Nitro release in an isolated stage

Use a separate configuration and a new stage for each rollout. Keep the production origin and database separate.
Do not use a production hostname, a public ingress rule or an enclave in debug mode.

## Build the collector

Use a Linux builder with the same architecture as the collector. Install Docker, jq and the reviewed Nitro CLI.
Use a Rust builder image with the matching musl target, C toolchain, CMake and binutils.
Use the [CA bundle tool](../scripts/nf/ca.ts) to fetch a candidate with `node scripts/nf/ca.ts YYYY-MM-DD > .tmp/candidate.pem` after you create `.tmp`.
Use `latest` in place of the date to fetch the newest dated [curl.se bundle](https://curl.se/docs/caextract.html).
The build embeds the reviewed bundle in the enclave. The SDK checks the digest in the signed release.
Check the digest against the approved CA pin before use.
Pin the builder by digest. Record the builder, kernel, CLI and Nitro build image versions with the release.

1. Set `NANOFETCH_BUILDER` to the full image reference. Set `NANOFETCH_NITRO_CLI_SHA256` to the approved executable digest without a prefix.
2. Set `NANOFETCH_CA_BUNDLE` to the reviewed PEM file. Set `NANOFETCH_CA_HASH` and `NANOFETCH_RELEASE_TAG` to the approved 32-byte values. Use lowercase hex with `0x`.
3. Run `packages/tee/deploy/build.sh .tmp/nitro-release` from the repository root. The output directory must be new.
4. Check the two executable comparisons and the PCR0, PCR1 and PCR2 comparison. Independently repeat the build on a second builder.
5. Review the exact image digest and measurements before signing the release.

The script compares measured content. EIF metadata can differ between builds. Use the exact approved EIF for deployment.
Confirm both real boot documents against the circuit before release.

## Assemble the deployment

Copy the circuit release files to the same directory. Include `registration.r1cs`, `registration.pk`, `registration.vk`,
`compact.key`, `Verifier.sol` and the Linux x86-64 `nitro-prover` executable.
Include every optional file listed in the manifest.
If the manifest pins `registration.pk.raw`, the [stack](../sst.config.ts) uploads that proving key. Otherwise it uploads `registration.pk`.
The CLI checks each digest before SST uploads files.
The collector role can read only the parent and EIF prefix. The prover role has a separate prefix and credential.

Use the [verifier manifest](implementation.md#verifier-manifest). Set `releaseAuthority` to the raw Ed25519 public key in lowercase hex with `0x`.
Use the canonical JSON body as the input to SHA-256 and Ed25519. Save the body as `manifest.json`.
Save the detached 64-byte signature as `manifest.sig`. Keep the signing key outside the workspace.
The release authority signs manifests. The enclave generates separate BLS and ML-DSA keys for each session to sign observations.

Copy the root configuration to `.tmp/nitro.json`. Keep the approved CA pin. Set the hosted tier and leave the collector URL empty.
Add the following fields to the optional deployment section. Replace the angle brackets with approved pins.

```json
{
  "name": "nitro-review",
  "collector": {
    "provider": "nitro",
    "architecture": "arm64",
    "image": "<0x SHA-256 of collector.eif>",
    "parent": "<0x SHA-256 of nanofetch-parent>",
    "sessionTtlSeconds": 86400
  },
  "verifier": {
    "directory": ".tmp/nitro-release",
    "manifest": "<0x SHA-256 of canonical manifest body>",
    "releaseAuthority": "<0x Ed25519 public key>"
  },
  "prover": {
    "runner": "gnark-cpu",
    "instanceType": "c8a.8xlarge",
    "market": "spot",
    "onDemandFallback": true
  },
  "renewBeforeSeconds": 900,
  "autoRegister": []
}
```

Check the [supported EC2 sizes](https://docs.aws.amazon.com/enclaves/latest/user/nitro-enclave.html) in the target region.
For this Arm example, use `aws.instanceType` of `c6g.large`, one enclave CPU and 512 MiB of enclave memory.
Set `aws.market` to `spot` or `on-demand` for the collector. A fallback affects only the temporary prover.
For an NVIDIA L4 prover, set `prover.runner` to `gnark-icicle` and `prover.instanceType` to `g6.xlarge` or `g6.2xlarge`.
The host sets `NANOFETCH_GPU_PIN_KEYS=1` and `ICICLE_MSM_MAX_WINDOW=13` (W13).
ICICLE v3.2.2 defaults to window 16, which causes an illegal memory access on Ada Lovelace (`sm_89`).
The prover uses 13 for an unset or empty window and rejects values outside `1..15`.

Verified warm proofs took 4.75 seconds on `g6.xlarge` and 4.71 seconds on `g6.2xlarge` at W13.
The [cost model](research/hosting.md#cost-model) estimates less than USD 1 per month for temporary prover compute.
It assumes one daily renewal for 31 days and 90 billed seconds per launch.

Use the [CUDA builder](../packages/circuits/Dockerfile.cuda) from the repository root.

```sh
docker build --platform linux/amd64 -f packages/circuits/Dockerfile.cuda --output type=local,dest=.tmp/cuda .
```

Copy `nitro-prover` and `icicle-backend.tar.gz` from `.tmp/cuda/release` to the release directory.
Pin both files and `registration.pk.raw` in `proof.artifacts`.
For a native build, set `ICICLE_LIB_DIR` and `ICICLE_BACKEND_INSTALL_DIR` to the ICICLE v3.2.2 library and backend directories.
Run `packages/circuits/release/artifacts.sh --runner gnark-icicle "$release" "$work" "$pin"` with the approved ceremony digest.

The gateway caps request duration and transport timeout at 24 seconds. The proxy stops each observation or proof after 26 seconds.
Qualify the prover with the full circuit under that deadline before rollout.
Size the prover and renewal margin from the measured startup and proof times. Keep automatic registry publication disabled.
The gateway uses the SDK to verify the registration proof before it serves observations.

## Set the AWS region

Set `aws.region` in the stage configuration. The CLI sets both `AWS_REGION` and `AWS_DEFAULT_REGION` from this value for SST.
The stack stops if an explicit `AWS_REGION` differs from the configuration.
The deploy and destroy workflows read `aws.region` from `nanofetch.config.json` before they configure AWS credentials.
Remove the GitHub variable `AWS_REGION` or set it to the same value. A conflict stops either workflow.
Use the same region for deployment and removal.

## Supply the release to CI

If `nanofetch.config.json` has no `deployment` section, the deploy workflow skips the download.
For a Nitro deployment, set both values in the GitHub deployment environment.

1. Create a gzip tar archive with the signed release files at its root.
   Include `manifest.json`, `manifest.sig`, `collector.eif`, `nanofetch-parent`, and all circuit files listed above.
   Include both proving keys and `icicle-backend.tar.gz` for ICICLE. Use regular files only.
2. Set `RELEASE_BUNDLE_URI` to the `s3://` object URI or a direct `https://` URL without redirects.
   Use a secret for a signed URL. The secret takes precedence over the variable.
   For S3, grant the deployment role read access to the object.
3. Set `RELEASE_BUNDLE_SHA256` to the SHA-256 digest of the compressed archive.
   Use 64 lowercase hex digits with an optional `0x` prefix. The variable takes precedence over the secret.
4. Set `deployment.verifier.directory` to an empty or new directory inside the repository. Do not use links or `..` components.

CI checks the archive digest before extraction. Then `pnpm nf doctor` and `pnpm nf deploy` check the signature and release pins.

### Production collector

The production workflow adds `--preserve-running-collector` to `--stop-after-verify`.
Before SST runs, the CLI checks the stage inventory, signed release, collector identity and gateway readiness.
After SST runs, it checks the EC2 instance, API endpoint and boot generation again.
If they match, the CLI keeps the collector running. The gateway continues to manage any session renewal.
If SST or a migration fails, the CLI protects the previously verified instance during cleanup.

For a new host, a changed release or an unavailable session, the workflow uses the normal stop and restart sequence.
Check `collectorPreserved` in the deployment result. In either case the public gateway must report a ready session within 20 minutes.
Temporary stages always stop after verification.

## Check the internal interfaces

The [proxy](../packages/tee/proxy/handler.ts) connects to the private hosts. The [fleet controller](../packages/tee/fleet/handler.ts) manages prover capacity.
Use the [Worker client](../packages/service/src/cloudflare/pool-api.ts) and the [command decoder](../packages/tee/src/wire.rs)
as the wire contract. Keep these requests off the public gateway. Send JSON with a service bearer token.
Use a 64-digit lowercase hex job ID without a prefix. Use the [protocol encodings](protocol.md) for hashes, keys and signatures.

1. Read `GET /health`. Check protocol version 2, the replica, boot generation, release tag, CA hash and key inventory.
2. Send `POST /` to the fleet function with `command`, `jobId`, `market` and `manifestDigest`.
   Reuse the job ID for `start`, `status` and `release`. Wait for `running` and use the returned ticket in `X-Prover-Ticket`.
   Check `GET /prover/health` for the expected digest, a loaded key and an idle prover.
3. Send `POST /observe` with `command` set to `boot`, plus `replicaId`, `bootGeneration`, `sessionGeneration` and `ttlSeconds`.
   Check [bootUserData](protocol.md#boot-credential). Decode the standard base64 `attestationDocument` and hash the raw COSE bytes with SHA-256.
   Keep that digest for retries. Do not log the document or the ticket.
4. Send `POST /prover/prove` with `jobId`, `sessionGeneration`, `manifestDigest`, `evidenceDigest`, `releaseTag`, `caHash`,
   `keyHash`, `publicKey`, `ttlSeconds` and `attestationDocument`. Check `ok`, `jobId`, `manifestDigest`, `session` and `metrics`.
   Verify and store the session before releasing the prover. Require a 576-byte registration proof.
5. For `activate` and `retire`, send the three generation identifiers and `keyHash` to `POST /observe` with the command.
   For `collect`, also send `jobId`, `attemptGeneration`, `policyHash`, `policy` and `programLimits`.
   The attempt limits cover JSON depth, expression depth, steps, array bytes and payload bytes.
   Check all echoed identifiers, the selected key, the signed result and the buyer cutoff before settlement.

## Configure optional registry publication

Use an empty `autoRegister` list for local verification only.
For publication, set `deployment.publisher` to a private Cloudflare Worker service in the same account.
Give the signing service its own credentials and release pins. Keep chain keys out of the gateway.
Each target must match a signed registry. Use `evm:<chainId>:<registryAddress>` or `solana:<cluster>:<programId>`.

The gateway sends `POST /register` through the service binding. The JSON request contains
`id`, `target`, `manifestDigest` and the verified `session` record. Check the target and proof before signing.
Use `id` to reconcile an earlier submission. Read the registry again after a reorganization.
Return `pending` until the registry confirms the exact session times.
Return a JSON object with `id`, `target`, `deploymentId`, `keyHash`, `issuedAtMs`, `expiresAtMs`,
`transaction` and `status` equal to `pending` or `confirmed`.
A missing confirmation does not require a new proof.

## Rehearse and roll back

Run these commands only for an authorized staging trial. A nonzero doctor result stops the trial.
The doctor checks provider access, the Ed25519 signature, file digests, PCRs, CA validity, and EC2 quotas.
Exit code 2 blocks deployment until you correct the tool, credential, or quota error. Never put credentials in the configuration or command arguments.

```sh
pnpm build
pnpm nf doctor --config .tmp/nitro.json --tier hosted --stage release-review --json
pnpm nf secrets ensure --config .tmp/nitro.json --stage release-review
pnpm nf deploy --config .tmp/nitro.json --stage release-review --stop-after-verify
```

The CLI stops the collector and releases temporary provers by default. Check the stage after the health check. This check alone does not qualify a release.
For an authorized continuous service test, start the stage collector. This incurs EC2 charges until you stop it.

```sh
pnpm nf fleet status --config .tmp/nitro.json --stage release-review
pnpm nf fleet start --config .tmp/nitro.json --stage release-review --yes
```

Submit an authorized observation or configure an approved schedule to start registration. Health reads cannot start a prover.
Verify two policies with one key.
Confirm that a renewal uses one proof. Interrupt a Spot prover and verify one On-Demand attempt.
Check the old key during handover. Verify that the old key rejects new work after activation.
Inspect the stage for running provers after each trial. The scheduled cleanup function checks for expired hosts every minute.

Stop the trial after the last observation. This also terminates the temporary prover.

```sh
pnpm nf fleet stop --config .tmp/nitro.json --stage release-review --yes
pnpm nf fleet status --config .tmp/nitro.json --stage release-review
```

For rollback, keep the previous verified stage available. Direct the test client back to its original endpoint.
Check its signed observations and history before you remove the replacement.
Do not restore signing keys or copy unscoped archive rows into a trusted deployment.

```sh
pnpm nf doctor --config .tmp/nitro.json --tier hosted --stage release-review --json
pnpm nf destroy --config .tmp/nitro.json --stage release-review --yes
```

Confirm that the stage has no remaining instances, volumes, interfaces or artifact bucket.
Preserve the approved manifest and release artifacts outside the stage.

## Measure the trial

Record each collector start, proof attempt, release, renewal and missed collection. Compare scheduled intervals with the archived observation times.
Keep gaps in the report. Include Spot failures and the time until EC2 confirms termination.
Set the renewal margin from cold starts, key loading, proving, verification, a retry, publication and clock skew.

Use the rates for the selected region and the measured billable seconds for each attempt.

```sh
pnpm nf cost --config .tmp/nitro.json --collector-usd-hour "$COLLECTOR_RATE" \
  --prover-usd-hour "$PROVER_RATE" --prover-seconds "$PROVER_SECONDS" \
  --fallback-usd-hour "$FALLBACK_RATE" --fallback-seconds "$FALLBACK_SECONDS"
```

The estimate covers 30 days of EC2 compute. The fallback case adds one On-Demand attempt to every cycle.
Reconcile the trial with provider bills. Include storage, public IPs, network, Worker, database and registry fees.
