# Implement a proof for one Nitro observation

Deliver one command that starts a Nitro-capable EC2 instance, requests a fresh BTC observation, verifies its proof on the caller's machine, and removes the AWS stage. The parent returns a complete result that an application can use directly. A future gateway in `packages/service` can forward this result and handle authentication. [Current observation protocol](../packages/tee/README.md)

## 1. Set up the circuit package

Use the Nargo workspace at `packages/circuits`. The `observation` package contains the single observation circuit. The `qualification` package tests ES384 separately. Pin ProveKit `v1.0.3` and its compatible Noir toolchain, `1.0.0-beta.26`. Use the native Spartan/WHIR zero-knowledge proof and the off-chain verifier. [ProveKit release](https://github.com/worldfnd/provekit/releases/tag/v1.0.3) · [Compiler dependencies](https://github.com/worldfnd/provekit/blob/v1.0.3/Cargo.toml)

Add commands to test the Noir code, prepare the prover and verifier keys, prove a saved observation, and verify the proof. Prepare the keys once per circuit release. Record the compiler, backend, dependency revisions, circuit bounds, public input order, and artifact digests in the release manifest. Give the caller a trusted copy of the verifier key and manifest.

First, exercise the full native toolchain on the ES384 signature in the [saved AWS observation](../packages/tee/verify/testdata/nitro-v2.json). Hash the original COSE signature input with SHA-384 inside the circuit. Verify it with the P-384 leaf key from the fixture. The fixture uses a valid high-S signature. Test both valid forms and a damaged signature. Record proof size, peak memory, and prove and verify times. This test establishes backend support for the signature operation. The complete observation proof also needs the certificate and field checks below.

## 2. Prove the signed observation

Use the final Nitro attestation document as the private witness. Use the [Go attestation verifier](../packages/tee/protocol/cose.go) as the reference for the accepted document format.

1. Parse the bounded COSE and CBOR fields. Support the indefinite-length maps that Nitro emits. Reject duplicate keys. Constrain each offset, length, and decoded field used by the circuit to the original bytes.
2. Validate the leaf certificate and its X.509 path to AWS Nitro Root-G1. Pin the root in the circuit. Check issuer signatures, CA constraints, key usage, and validity at the signed timestamp. Document the supported DER profile and reject inputs outside it.
3. Verify the protected ES384 signature with that leaf key. Use the original protected header and payload bytes in the COSE signature input. Check the v2 document fields, including the nonzero PCR0, PCR1, and PCR2 measurements.
4. Write the 32-byte `user_data` digest first, followed by PCR0, PCR1, and PCR2. Append the signed `observedAtMs`, then the start and end of the signing chain's validity interval. Derive the interval from the certificates on the verified path. Encode each digest or PCR as unsigned 16-byte big-endian limbs, most significant first. Encode each time as Unix milliseconds in a `u64`. Range-check all 14 public elements and publish a test vector for their order.

The caller verifies the proof with its pinned key. It computes `SHA256("nanofetch:observe:v2" || canonicalPayload)` over the received payload bytes and compares it with the authenticated digest. It compares the PCRs with its approved release. Reuse the [Go observation checks](../packages/tee/verify/main.go) for the policy, request, HTTPS CA, challenge, output decoding, and time rules. Live verification also checks the signing chain's validity against the caller's clock.

Accept the saved hardware fixture with both verifiers and compare the decoded result. Test rejection of a wrong root, invalid certificate path, invalid signature, zero PCR, changed public time, and mismatched payload. Test the caller with a different challenge and verifier key. Cover both live and historical time checks.

## 3. Generate the proof on the EC2 parent

Extend the existing [parent handler](../packages/tee/parent/main.go) at `POST /observe`. Preserve the existing raw response for raw requests. For `evidenceKind: "zk"`, send the normal job to the enclave. After a successful fetch, pass that job's final document to the pinned native prover on the parent. Verify the generated proof and compare its public inputs with the raw evidence before returning success.

Install the Linux prover and prepared artifacts with the parent during host setup. Use the stage's private S3 bucket to distribute them and check their release digests. Keep the prover outside the measured enclave image. Start with one proof job at a time. Give each job a private work directory and a deadline. Cancel the prover and remove witness files on failure, timeout, or disconnect. Return a proof-stage error if proving fails.

The proposed JSON success response carries these fields.

| Field | Contents |
| --- | --- |
| `evidenceKind`, `profileId`, `verifierKeySha256` | `zk-nitro-v2`, the circuit profile ID, and the SHA-256 digest of the verifier key. The caller checks these against its release manifest. |
| `rawEvidence` | The existing three-field `raw-nitro-v2` response. It carries the exact canonical payload and Nitro document in base64. |
| `proof`, `publicInputs` | Base64 native proof and its ordered public elements as decimal strings. Check each element against the verified proof. |
| `observation` | Feed name and ID, policy hash, request hash, HTTPS CA digest, challenge, start time, signed end time, source time when present, and decoded output. Preserve exact integer strings such as `markPrice`. The caller compares this view with the result it derives from the verified bytes and its policy. |

Size the ZK response limit from the full proof and its base64 encoding. Measure the parent with the enclave's CPU and memory reserved. Use the measurements to set the proof deadline and HTTP timeouts. The current parent write timeout and test client timeout are both 45 seconds. Check live freshness at delivery using the caller's configured maximum age.

## 4. Verify one request on real AWS hardware

Add a `test-zk` subcommand to `pnpm --dir packages/tee nitro`. Reuse the stage lock, fresh-stage check, provisioning, restart test, and teardown from the [existing AWS test](../packages/tee/scripts/aws.sh).

1. Start a fresh stage and a Nitro-capable EC2 parent. Boot the release enclave and compare PCR0, PCR1, and PCR2 with the caller's trusted measurements. Check the installed prover and artifact digests.
2. Generate a random 32-byte challenge on the caller's machine. Send one `POST /observe` directly to the parent with `evidenceKind: "zk"`, the [Hyperliquid BTC mark feed](../packages/policies/feeds/hyperliquid-perp-btc-mark.json), expected policy and CA hashes, and the challenge.
3. Require a successful ZK response from that live fetch. On the caller's machine, verify the native proof and the enclosed raw evidence independently. Match their digest, measurements, signed time, chain interval, and decoded observation. Print the verified mark price with its scale, feed, and observation time. Fail the live test if the result exceeds the caller's freshness limit.
4. Save the exact request, complete response, verified summary, policy, CA inputs, trusted measurements, verifier artifacts, and timings under the existing run directory. Record instance type, enclave allocation, peak prover memory, and proof size. Report the path to the complete result.
5. Remove the stage on success or failure and check for remaining stage resources. Replay the saved result locally in historical mode after teardown. The hardware test passes when a caller can verify the fresh response at delivery and verify the same saved observation after the host is gone.
