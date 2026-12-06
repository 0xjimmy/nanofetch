# Verify a Nitro HTTPS observation

Any operator can run the same approved enclave image. The caller pins the release measurements (PCR0, PCR1 and PCR2), a fixed policy, the SHA-256 digest of the HTTPS CA bundle, and both Barretenberg verification keys. The verifier contains AWS Nitro Root-G1. Each successful request returns a ZK proof bound to a Nitro attestation and a result.

## From policy to result

| Code | Operation |
| --- | --- |
| `parent/main.go` and `parent/proxy.go` | `POST /observe` accepts one feed name or one inline policy and a nonzero challenge. The parent sends the policy, CA file, and challenge to the enclave on virtual socket port 5000. On port 5001 it resolves the destination and relays TLS bytes. `GET /health` reports enclave and prover status. |
| `protocol/policy.go` | `LoadAndHashPolicy` validates the fixed policy and computes its hash. `ResolveRequest` serializes the full HTTP/1.1 request once and hashes the bytes that the enclave will send. The output schema belongs to the policy. |
| `enclave/fetch.go` and `enclave/nsm.go` | `ExecuteVerifiedFetch` gets a signed start time from the Nitro Security Module (NSM). Go completes a fresh TLS 1.3 handshake inside the enclave. It verifies the server name and certificate chain at that time with the supplied CA bytes. The enclave reads one bounded, uncompressed HTTP 200 response. |
| `protocol/extract.go` and `protocol/codec.go` | `ExecuteExtraction` applies the policy to strict JSON and packs the output fields in order. Integers use big-endian encoding. `dec` checks fixed-point precision. `div_half_even` rounds ties to even. Lists apply their item expression to each element. |
| `enclave/fetch.go` | After extraction the enclave asks Nitro to sign the observation digest. Each NSM call uses a fresh private nonce and checks the returned nonce and user data. The final document supplies the observation time. The enclave checks the duration and source time before returning evidence. |
| `verifier/verifier.go` and `protocol/cose.go` | `VerifyObservation` checks the original COSE signature, X.509 chain, release measurements, payload digest, fixed request, CA digest, challenge, and times. The native ZK verifier uses this function. |

The policy package ships 18 BTC price feeds. It can generate a new fixed definition or download and check a dated CA bundle. To change the market or selector, generate a new policy. To change the HTTPS roots, give the enclave the new PEM and give the verifier its independently accepted digest. Each change can use the same release image. [Policy examples and commands](../policies/README.md)

## Evidence and trust

A successful parent response has `evidenceKind: "zk-nitro-v2"`. It contains Barretenberg proofs and a `rawEvidence` object. In that object, `canonicalPayload` and `attestationDoc` contain base64-encoded bytes. The parent does not serve that object on its own. Failures include a stage and a code.

`user_data = SHA256("nanofetch:observe:v2" || canonicalPayload)`. The domain tag is literal ASCII. Only the final document leaves the enclave. The consumer relies on the measured code for the start-time read, the TLS handshake and the transformation. `observedAtMs` comes from the signed Nitro document. The 181-byte payload header has this order.

| Offset in bytes | Field | Width |
| --- | --- | --- |
| 0 | Version 2 | 2 |
| 2 | Feed ID, policy hash, request hash, HTTPS CA bundle hash | 32 each |
| 130 | NSM start time in Unix milliseconds | 8 |
| 138 | Source time present | 1 |
| 139 | Source time in Unix milliseconds, zero for fetch-time policies | 8 |
| 147 | Caller challenge | 32 |
| 179 | Output length in bytes | 2 |
| 181 | Packed output | Exactly the specified length |

The feed ID hashes `"nanofetch:feed-id:v1" || name`. The policy hash covers `"nanofetch:policy:v1" || canonicalPolicyJSON`. The request hash covers `"nanofetch:request:v2" || HTTP/1.1 request bytes`. A selector change can leave the HTTP request identical and still changes the policy hash. The CA digest covers the exact PEM file, including line endings.

- **Image and origin.** AWS authenticates the image measurements and the data that image submitted. The release pin selects the code that owns TLS and performs extraction. HTTPS authenticates the upstream under the selected CA bundle. The upstream remains responsible for the accuracy and meaning of its data. [AWS attestation verification](https://docs.aws.amazon.com/enclaves/latest/user/verify-root.html)
- **Live use.** The verifier checks the Nitro signing chain at the signed time and at the caller's current time. The default maximum observation age is 60 seconds. The default future clock tolerance is zero. An event-time policy also checks its source time at observation and use. The tighter caller and feed limits apply. A fetch-time policy establishes when the enclave read the value.
- **CA changes.** Optional `--ca-active-from-ms`, `--ca-retire-at-ms` and `--ca-distrust-from-ms` use Unix milliseconds. The entire fetch must fall inside the trusted interval. Live use also requires the bundle to be trusted now. Retirement and distrust cutoffs are exclusive upper bounds.
- **Archive use.** `--historical` checks the chain and applicable feed and CA rules at observation time. Supply the cutoff that the consumer currently accepts, including a retroactive compromise date. Archive verification makes no claim of present freshness.
- **Replay and availability.** For a fresh request, generate 32 random bytes and send the lowercase hex as `challenge`. Pass that same value to the verifier. Consume it atomically if the action is single-use. For a latest-value store, compare the verified source or observation timestamp to the stored value. A host can delay, select or withhold valid observations.
- **Proof requests.** The client can omit `evidenceKind` or send `"zk-nitro-v2"` or `"zk"`. The parent returns HTTP 503 until a proof release is installed. [Run the ZK checks](../circuits/README.md)

Use `caDate` to select a staged CA bundle or `caPem` to send the PEM bytes inline. Do not send both. The enclave hashes the exact PEM bytes in either case.

## Run the checks

Run `pnpm install` from the repository root. The scripts use Linux, Go 1.26 or later, Node 24 or later, pnpm, jq, curl, and OpenSSL. `pnpm check` runs the offline checks and verifies a saved AWS observation. It does not need AWS credentials or an SST provider install.

Prepare a [proof release](../circuits/README.md#prepare-a-proof-release), then run `pnpm --dir packages/tee test:local` to prove and verify a saved Nitro observation without an EC2 host.

Go's standard library handles TLS, hashing, signatures, and X.509. External Go modules handle AWS CBOR, virtual sockets, Linux system calls, and HTTP header validation.

To test on AWS, use AWS CLI v2 with a signed-in profile and a configured region. The AWS scripts also use GNU tar and `flock`. Docker and the Nitro CLI run on EC2. Run these commands from the repository root.

```sh
pnpm --dir packages/tee sst:install
pnpm --dir packages/tee check:infra
pnpm --dir packages/tee nitro test-zk
```

The test starts a fresh EC2 host and checks the enclave measurements after a restart. It verifies a cold proof for Hyperliquid and a fresh observation that reuses all four certificate proofs. Only the caller's IPv4 address can reach the parent by default. The test removes the stage, checks for remaining resources, and verifies both proofs offline. Each run saves its artifacts under `.tmp/aws-e2e/<stage>/<run>`.

To keep a host running for local gateway development, run `pnpm --dir packages/tee nitro up demo`. Use `nitro status demo` to inspect the stage and `nitro destroy demo` to remove it. The lifecycle script uses the prepared release in `packages/circuits/target/release` unless you set `NANOFETCH_PROOF_RELEASE` to a different absolute path.

## Configure on-demand start and stop

Use a separate stage for fleet control. Set the SST secret `FleetControlToken` in both the AWS and Cloudflare stacks to the same random token. Set `NANOFETCH_FLEET_ENABLED=1` when you run `nitro up`. The AWS stack adds a Lambda endpoint with permission to describe, start, and stop the one Nitro host. Use the `fleetControlUrl` output as the Worker controller URL.

To keep the proof endpoint stable across EC2 restarts, create a named Cloudflare Tunnel that routes to the parent's local port. Protect the published hostname with an Access policy for the gateway's service token. Put the tunnel connector token in AWS Secrets Manager as a plain secret value. Set `NANOFETCH_TUNNEL_SECRET_ARN` to that secret's ARN before `nitro up`. The setup grants the host access to that one secret and installs the connector as a boot service. The token file is readable only by root.

After setup, test the host's ZK health through the authenticated tunnel. Stop the dedicated host once before the first gateway request if you want the test to begin from standby. The Worker starts it on the next authorized queued request. The parent waits for the EC2 clock to synchronize before it accepts proof jobs. The Worker stops the host after five minutes with no queued or active proof jobs. Use `nitro destroy <stage>` when you no longer need the stage.

The demo compares all three PCRs with `packages/tee/measurements.json`. To use a different approved release, set `NANOFETCH_MEASUREMENTS` to the absolute path to its release file. The Dockerfile pins the Go builder by digest. The application image has one static binary with a fixed file timestamp. The x86-64 demo uses the Amazon Linux 2023 Nitro CLI and boot files from RPM release `1.5.3-0.amzn2023`.

## Reproduce the release measurements

On a separate x86-64 Linux machine with Docker and the same Nitro CLI and boot files, run these commands from `packages/tee`. Building the image does not require Nitro hardware. Distribute the approved measurements through the same trusted channel as the reviewed code. The consumer can then use an untrusted observation host.

```sh
docker build --platform linux/amd64 -f build/Dockerfile --target enclave -t nanofetch-enclave:demo .
nitro-cli build-enclave --docker-uri nanofetch-enclave:demo --output-file /tmp/nanofetch.eif > /tmp/nanofetch-measurements.json
diff -u measurements.json /tmp/nanofetch-measurements.json
```

## Verify a saved result

For a saved ZK result, use the [native verifier](../circuits/README.md#check-a-disposable-aws-stage). To inspect only the Nitro attestation from a saved bundle, extract its `rawEvidence` to `attestation.json`. Run this command from `packages/tee` with the saved challenge in `CHALLENGE` and the trusted measurements path in `RELEASE_MEASUREMENTS`.

```sh
go run ./verify --historical \
  --response attestation.json \
  --policy ../policies/feeds/hyperliquid-perp-btc-mark.json \
  --ca "$RUN/bundle.pem" --measurements "$RELEASE_MEASUREMENTS" \
  --challenge "$CHALLENGE"
```

To verify an archived v1 observation, use the verifier, policy and measurements from that run. The original demo saved two files locally under `.tmp/aws-e2e/`. Its source archive was `tee-src.tar.gz` (SHA-256 `b9d702167c86882783b75c085c41af27e466ee69ff6b05a90a0653ba89f5c329`). Its Linux verifier was `nanofetch-verify` (SHA-256 `f0d4e23b1722ff0f848f37704cce857aa2d3e84c2d97eaef77bb982b7f55e811`).
