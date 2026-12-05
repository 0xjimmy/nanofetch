# Verify a Nitro HTTPS observation

Any operator can run the same approved enclave image. A caller pins three inputs independently of the operator. They are the release measurements (PCR0, PCR1 and PCR2), a fixed policy, and the SHA-256 digest of the HTTPS CA bundle. The verifier contains AWS Nitro Root-G1. Each successful fetch returns one Nitro attestation document bound to one result. A new host or a restarted enclave can serve the next request immediately.

## From policy to result

| Code | Operation |
| --- | --- |
| `parent/main.go` and `parent/proxy.go` | `POST /observe` accepts one feed name or one inline policy. The parent passes the policy, CA file and optional challenge to the enclave on virtual socket port 5000. On port 5001 it resolves the destination and relays encrypted TLS bytes. `GET /health` checks the enclave protocol version. |
| `protocol/policy.go` | `LoadAndHashPolicy` validates the fixed policy and computes its hash. `ResolveRequest` serializes the full HTTP/1.1 request once and hashes the bytes that the enclave will send. The output schema belongs to the policy. |
| `enclave/fetch.go` and `enclave/nsm.go` | `ExecuteVerifiedFetch` gets a signed start time from the Nitro Security Module (NSM). Go completes a fresh TLS 1.3 handshake inside the enclave. It verifies the server name and certificate chain at that time with the supplied CA bytes. The enclave reads one bounded, uncompressed HTTP 200 response. |
| `protocol/extract.go` and `protocol/codec.go` | `ExecuteExtraction` applies the policy to strict JSON and packs the output fields in order. Integers use big-endian encoding. `dec` checks fixed-point precision. `div_half_even` rounds ties to even. Lists apply their item expression to each element. |
| `enclave/fetch.go` | After extraction the enclave asks Nitro to sign the observation digest. Each NSM call uses a fresh private nonce and checks the returned nonce and user data. The final document supplies the observation time. The enclave checks the duration and source time before returning evidence. |
| `verify/main.go` and `protocol/cose.go` | `VerifyObservation` checks the original COSE signature bytes, X.509 chain, release measurements, payload digest, fixed request, CA digest, challenge and times. It decodes the result using the caller's policy. |

The policy package ships 18 BTC price feeds. It can generate a new fixed definition or download and check a dated CA bundle. To change the market or selector, generate a new policy. To change the HTTPS roots, give the enclave the new PEM and give the verifier its independently accepted digest. Each change can use the same release image. [Policy examples and commands](../policies/README.md)

## Evidence and trust

A success has exactly three JSON fields. `evidenceKind` is `raw-nitro-v2`. `canonicalPayload` and `attestationDoc` carry base64-encoded bytes. Failures carry a stage and a code. A rejected upstream HTTP status also carries the numeric status.

`user_data = SHA256("nanofetch:observe:v2" || canonicalPayload)`. The domain tag is literal ASCII. Only the final document leaves the enclave. The consumer relies on the measured code for the start-time read, the TLS handshake and the transformation. `observedAtMs` comes from the signed Nitro document. The 181-byte payload header has this order.

| Offset in bytes | Field | Width |
| --- | --- | --- |
| 0 | Version 2 | 2 |
| 2 | Feed ID, policy hash, request hash, HTTPS CA bundle hash | 32 each |
| 130 | NSM start time in Unix milliseconds | 8 |
| 138 | Source time present | 1 |
| 139 | Source time in Unix milliseconds, zero for fetch-time policies | 8 |
| 147 | Caller challenge, zero if omitted | 32 |
| 179 | Output length in bytes | 2 |
| 181 | Packed output | Exactly the specified length |

The feed ID hashes `"nanofetch:feed-id:v1" || name`. The policy hash covers `"nanofetch:policy:v1" || canonicalPolicyJSON`. The request hash covers `"nanofetch:request:v2" || HTTP/1.1 request bytes`. A selector change can leave the HTTP request identical and still changes the policy hash. The CA digest covers the exact PEM file, including line endings.

- **Image and origin.** AWS authenticates the image measurements and the data that image submitted. The release pin selects the code that owns TLS and performs extraction. HTTPS authenticates the upstream under the selected CA bundle. The upstream remains responsible for the accuracy and meaning of its data. [AWS attestation verification](https://docs.aws.amazon.com/enclaves/latest/user/verify-root.html)
- **Live use.** The verifier checks the Nitro signing chain at the signed time and at the caller's current time. The default maximum observation age is 60 seconds. The default future clock tolerance is zero. An event-time policy also checks its source time at observation and use. The tighter caller and feed limits apply. A fetch-time policy establishes when the enclave read the value.
- **CA changes.** Optional `--ca-active-from-ms`, `--ca-retire-at-ms` and `--ca-distrust-from-ms` use Unix milliseconds. The entire fetch must fall inside the trusted interval. Live use also requires the bundle to be trusted now. Retirement and distrust cutoffs are exclusive upper bounds.
- **Archive use.** `--historical` checks the chain and applicable feed and CA rules at observation time. Supply the cutoff that the consumer currently accepts, including a retroactive compromise date. Archive verification makes no claim of present freshness.
- **Replay and availability.** For a fresh request, generate 32 random bytes and send the lowercase hex as `challenge`. Pass that same value to the verifier. Consume it atomically if the action is single-use. For a latest-value store, compare the verified source or observation timestamp to the stored value. A host can delay, select or withhold valid observations.
- **Proof scope.** `evidenceKind: "zk"` returns HTTP 501. The sole deferred TEE feature is the host-side ZK proof of the same authenticated statement. The current verifier authenticates Nitro evidence directly. A future circuit must constrain the document signature, trust root, measurements, payload digest and signed time.

## Run the checks

Run `pnpm install` from the repository root. The scripts use Linux, Go 1.26 or later, Node 24 or later, pnpm, jq, curl, and OpenSSL. `pnpm check` runs the offline checks and verifies a saved AWS observation. It does not need AWS credentials or an SST provider install.

With a prepared circuit release, the parent accepts `evidenceKind: "zk"` on `POST /observe`. Include a nonzero 32-byte caller challenge. The response carries the raw evidence, native proof, public inputs, verifier key digest, and decoded observation. Run the hardware proof test with `pnpm --dir packages/tee nitro test-zk`. [Circuit setup and verification](../circuits/README.md)

Run `pnpm --dir packages/tee test:local` to test the fixed feeds over HTTPS with a synthetic NSM. The local test builds a test-only verifier with `-tags dev_nsm`. The normal verifier pins AWS Root-G1. The enclave for AWS builds with `-tags nitro` and uses `/dev/nsm` and virtual sockets.

Go's standard library handles TLS, hashing, signatures, and X.509. External Go modules handle AWS CBOR, virtual sockets, Linux system calls, and HTTP header validation.

To test on AWS, use AWS CLI v2 with a signed-in profile and a configured region. The AWS scripts also use GNU tar and `flock`. Docker and the Nitro CLI run on EC2. Run these commands from the repository root.

```sh
pnpm --dir packages/tee sst:install
pnpm --dir packages/tee check:infra
pnpm --dir packages/tee nitro test
```

The test starts a fresh EC2 host, builds the enclave, checks its measurements, and verifies an observation for each reachable feed after an enclave restart. It permits inbound traffic from the caller's IPv4 address by default. Only an upstream Binance HTTP 403 or 451 counts as a blocked feed. Other errors fail the test. The test removes the stage and checks AWS for remaining resources. Shared SST account state stays in place. Each run keeps its logs, CA bundle, policies, requests, and evidence under `.tmp/aws-e2e/<stage>/<run>`.

To start a host without running the feed tests, use `pnpm --dir packages/tee nitro up demo`. Use `nitro status demo` with the same package command to inspect the host. Use `nitro destroy demo` to remove it. Use `destroy` also if an interruption prevents automatic cleanup. To keep a successful test stage, set `NANOFETCH_KEEP_INFRA=1`.

The demo compares all three PCRs with `packages/tee/measurements.json`. To use a different approved release, set `NANOFETCH_MEASUREMENTS` to the absolute path to its release file. The Dockerfile pins the Go builder by digest. The application image has one static binary with a fixed file timestamp. The x86-64 demo uses the Amazon Linux 2023 Nitro CLI and boot files from RPM release `1.5.3-0.amzn2023`.

## Reproduce the release measurements

On a separate x86-64 Linux machine with Docker and the same Nitro CLI and boot files, run these commands from `packages/tee`. Building the image does not require Nitro hardware. Distribute the approved measurements through the same trusted channel as the reviewed code. The consumer can then use an untrusted observation host.

```sh
docker build --platform linux/amd64 -f build/Dockerfile --target enclave -t nanofetch-enclave:demo .
nitro-cli build-enclave --docker-uri nanofetch-enclave:demo --output-file /tmp/nanofetch.eif > /tmp/nanofetch-measurements.json
diff -u measurements.json /tmp/nanofetch-measurements.json
```

## Verify a saved result

Run from `packages/tee`. Set `RELEASE_MEASUREMENTS` to `measurements.json` from the trusted checkout and the challenge saved by the caller. A production consumer must authenticate its release inputs independently of the host that supplies evidence.

```sh
go run ./verify --historical \
  --response "$RUN/feeds/hyperliquid-perp-btc-mark/response.json" \
  --policy ../policies/feeds/hyperliquid-perp-btc-mark.json \
  --ca "$RUN/bundle.pem" --measurements "$RELEASE_MEASUREMENTS" \
  --challenge "$(jq -r .challenge "$RUN/feeds/hyperliquid-perp-btc-mark/request.json")"
```

To verify an archived v1 observation, use the verifier, policy and measurements from that run. The original demo saved two files locally under `.tmp/aws-e2e/`. Its source archive was `tee-src.tar.gz` (SHA-256 `b9d702167c86882783b75c085c41af27e466ee69ff6b05a90a0653ba89f5c329`). Its Linux verifier was `nanofetch-verify` (SHA-256 `f0d4e23b1722ff0f848f37704cce857aa2d3e84c2d97eaef77bb982b7f55e811`).
