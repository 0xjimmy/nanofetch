# Direct Nitro observation

Run the fixed policy in one measured Go program. The caller can use any operator that runs the approved image. The operator needs no application signing key, lease or registry entry.

## What can change

| Input | What the caller checks |
| --- | --- |
| Host, account or enclave instance | The signed PCR0, PCR1 and PCR2 must still equal the release measurements. AWS authenticates the measurements. A host identifier has no role in acceptance. |
| Enclave binary, kernel or boot files | Build an enclave image file (EIF) from the reviewed sources. Approve its new measurements before accepting its evidence. |
| Market, URL, extraction or output schema | Pin the new fixed policy. Two policies can use the same request and select different fields. The policy hash distinguishes them. |
| HTTPS trust roots | Approve the hash of the new PEM file. Apply activation, retirement and compromise times for the bundle that was used. |
| Observation time and replay | Check the signed time and source time. For a one-time operation, match and consume a caller-generated challenge. |

## Execution and verification order

1. The parent sends the policy, CA bundle and optional challenge to the running enclave. The host relays TCP. A service starts the enclave on boot and restarts it after exit.
2. The enclave serializes the request and records the hash of the exact bytes. It reads and checks a nonce-bound NSM time, then authenticates the HTTPS server and sends those bytes.
3. The enclave checks HTTP framing and parses the response. It runs the policy, encodes the typed output, and gets a second nonce-bound Nitro document over the observation digest. The document supplies the end time.
4. The consumer verifies the Nitro PKI signature, release measurements, digest, policy, CA, request, challenge and applicable time rules. It decodes the verified result. Only the origin can vouch for the underlying fact.
5. If the caller requests ZK evidence, the configured parent uses the raw evidence to generate the observation and certificate-link proofs. The consumer still checks the raw evidence and applies its own freshness and replay rules. [Barretenberg proof reference](nitro-proof.md)

## Acceptance checks

- Run the Go tests and the policy package checks. Cover every shipped feed, the wire request, extraction, exact decimals, malformed inputs, root and measurement substitutions, stale evidence and CA rotation.
- Run `pnpm --dir packages/tee test:local` for live HTTPS with the test NSM. Run `pnpm --dir packages/tee nitro test` for hardware evidence. Match the PCRs against an approved release built separately from the observation host.
- Restart a non-debug enclave. Verify an observation from the replacement, then remove the stage. Confirm the instance, volume, VPC, network resources, bucket and IAM resources are gone. Retain the evidence locally for archive verification.

[Go package and run commands](../packages/tee/README.md) · [AWS Nitro trust model](https://docs.aws.amazon.com/enclaves/latest/user/verify-root.html)
