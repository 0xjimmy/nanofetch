# Implementation and release plan

[Architecture](architecture.md) · [Protocol](protocol.md) · [Backend evidence](research/backends.md)

Track development in [issue #27](https://github.com/0xjimmy/nanofetch/issues/27).

## Implementation sequence

1. **Freeze the test inputs.** Build the two Rust targets. Capture real boot documents on two Nitro hosts.
   Derive the session digest and both public limbs independently.
2. **Prove registration.** Implement the [full Nitro checks](protocol.md#nitro-validation) in Go gnark.
   Use disposable BLS12-381 Groth16 parameters for tests. Export the verifier and validate the same proof on each target.
3. **Test both chains.** Register the same session on the EVM and Solana. Verify repeated observations on each.
   Measure registration and receipt verification separately. Compare EVM gas with the [local controls](research/signatures.md#draft-registry-tests).
   Measure Solana transaction size and compute units.
4. **Select a prover.** Start with native gnark on CPU. Compare available runners on the same circuit and witnesses.
   Apply the [selection rule](research/hosting.md#selection-rule) and configure the fastest verified runner.
5. **Test continuous service.** Deploy the collector separately in a test environment.
   Run [renewal and failure tests](gateway.md#session-renewal) under load. Check that requests on a ready session never start a proof.
6. **Prepare release keys.** After review, freeze the circuit and run the [ceremony](research/backends.md#before-production).
   Repeat the [release tests](#release-tests) with the resulting artifacts before routing traffic.

## Proposed file tree

Keep one implementation of each policy rule. Build the measured collector and the parent as separate executables.
The tree shows source ownership. It omits tests, lockfiles and generated artifacts.

```text
nanofetch/
├── packages/
│   ├── tee/
│   │   ├── Cargo.toml
│   │   ├── src/
│   │   │   ├── lib.rs             Shared policy types, identifiers and byte formats
│   │   │   ├── policy.rs          Validation, wire request and limits
│   │   │   ├── dsl.rs             Parser and bounded evaluator
│   │   │   ├── abi.rs             Schema and exact struct encoding
│   │   │   ├── fetch.rs           TLS and bounded HTTP response
│   │   │   ├── signing.rs         Volatile key and receipt
│   │   │   ├── provider/nitro.rs  Attestation, nonce and signed time
│   │   │   └── bin/
│   │   │       ├── enclave.rs     Boot and collection entry points
│   │   │       └── parent.rs      Relay, supervision and prover dispatch
│   │   ├── proxy/handler.ts       VPC Lambda for health checks and collection
│   │   ├── fleet/handler.ts       Temporary prover lifecycle
│   │   └── deploy/                Image build and host startup
│   ├── circuits/
│   │   ├── go.mod
│   │   ├── relation/              Registration circuit
│   │   ├── nitro/                 Nitro evidence and certificate checks
│   │   ├── proof/                 Prove and verify with gnark
│   │   └── cmd/prover/main.go     Job transport and runner selection
│   ├── contracts/
│   │   ├── evm/                   Solidity verifier, registry and example consumer
│   │   └── svm/                   Solana verifier, session registry and example consumer in Rust
│   ├── sdk/                       @nanofetch/sdk uses viem for EVM types and Solidity ABI utilities
│   │   └── src/
│   │       ├── index.ts           Public types and exports
│   │       ├── client.ts          HTTP client and response checks
│   │       └── verify.ts          Policy hash, ABI decoder, and receipt checks
│   └── service/                   Cloudflare Worker and web app
│       ├── migrations/0000_init.sql
│       ├── public/                Static images
│       ├── tooling/               Bun build, dev server, UI installer, and Preact runtime
│       └── src/
│           ├── app.tsx            Hono routes and error pages
│           ├── catalog.ts         Feed policies and examples
│           ├── client.ts          Island hydration
│           ├── cloudflare/        Worker, PoolCoordinator, archive, payments, and verifier boundary
│           ├── routes/            API handlers, pages, and playground verifier worker
│           └── ui/                Shared layout, components, helpers, and styles
├── docs/examples/                 Shared review vectors
├── scripts/nf/ca.ts               Check and download HTTPS roots
├── scripts/nf.ts                  Operations CLI
├── nanofetch.config.json          Variant and infrastructure settings
└── sst.config.ts                  AWS and Cloudflare stack
```

### Rust build

[Cargo supports multiple binaries in one package](https://doc.rust-lang.org/cargo/reference/cargo-targets.html).
Start with one library and two binary targets. Build each with explicit features in separate invocations.
Keep platform code private to its target. Do not enable a union of host and enclave features in a release build.

| Target | Required capabilities | Exclude |
| --- | --- | --- |
| `enclave` | Policy, DSL, ABI, TLS, Nitro device, entropy, BLS and local transport | Proving keys, cloud SDKs, billing, databases and admin logic |
| `parent` | Host transport, encrypted relay, readiness, job control and proof dispatch | Signing secrets, TLS session keys and response plaintext |
| External prover | Pinned relation, key loading, proof generation and metrics | Origin calls, buyer data and signing key |
| Verifier | Pinned manifest, decoding, time and signature checks | Deployment credentials and automatic trust in the gateway |

Use [blst](https://github.com/supranational/blst) in short signature mode. Check the [receipt encoding](protocol.md#receipt-encoding) independently.
Evaluate [rustls with AWS-LC](https://docs.rs/rustls/latest/rustls/crypto/aws_lc_rs/kx_group/index.html)
and the [AWS NSM library](https://github.com/aws/aws-nitro-enclaves-nsm-api).
Compare static linking, native build inputs, image size, memory and reproducibility on the target architecture.
Check the dependency graph for each build and inspect the linked executable and final enclave image.
Keep one Rust package. Gate host dependencies by target features.
A single executable can contain linked libraries. Avoid custom TLS and cryptography.

### Interfaces

```text
enclave.boot(config, approvedBundle) -> publicKeys, bootEvidence, ttlSeconds
enclave.activate(keyHash) -> acknowledgement
enclave.collect(keyHash, policy) -> Result
enclave.retire(keyHash) -> acknowledgement
circuit.prove(bootEvidence, publicKeys, ttlSeconds, release) -> Session
sdk.resolveSession(pinnedManifest, keyHash, trustedRegistry?) -> verifiedSession
verifier.verifyLive(result, session, limits, options) -> live(values)
verifier.verifyHistory(result, session, options) -> historical(values)
evm.register(proofSchemeId, keyHash, issuedAtMs, expiresAtMs, registrationProof)
```

Use the [API types](api.md#result-and-session-lookup). Keep all enclave calls internal.
The gateway selects the active key for each collection attempt and [retires the previous key](gateway.md#session-renewal).
The enclave owns both key slots and [erases the secrets](protocol.md#key-retirement).
The parent relays encrypted traffic and dispatches boot evidence.
Run the hosted prover in a separate EC2 pool. A self-hosted deployment can keep it on a sufficiently large parent.
Bind remote transfers to an authenticated channel, job, generation, manifest and evidence digest.
Erase temporary witnesses after use. Exclude them from logs and snapshots.

Both SDK methods use one [internal verifier](protocol.md#verification). It [resolves the session](protocol.md#sdk-session-verification) before checking the receipt.
Keep live and historical values distinct in the SDK. The [HTTP client](api.md#sdk-verification-by-route) selects the method automatically.
The verification mode stays out of the HTTP request and signed result.
Only the caller can opt in to a registry from the [pinned manifest](#verifier-manifest).
The operator's `autoRegister` list and the HTTP response cannot select a registry for the caller.

### Solana SDK

Before submission, check the size of the complete serialized transaction against the
[selected Solana format](https://solana.com/developers/docs/core/transactions/versioned-transactions).
Include signatures, accounts and all application instructions. A fixed allowance for the payload alone is insufficient.

If the transaction is too large, return a local size error before sending it.
The application can select [another payload source](protocol.md#solana-payload-transport) and rebuild the transaction.
The SDK never truncates the payload, splits a transaction or uploads bytes automatically.

The [price example](examples/observation.json) uses a 64-byte payload, a 176-byte receipt and a 256-byte supplied key.
These total 496 bytes before transaction framing and application instructions.

### Another TEE provider

Keep the [Nitro checks](protocol.md#nitro-validation) in one provider module and its matching proof relation.
Separate the host controller from evidence verification. Adding a region or changing a scheduler does not change the feed.

For a Google Cloud trial, compare [Confidential Space token claims](https://docs.cloud.google.com/confidential-computing/confidential-space/docs/reference/token-claims)
with the requirements below. The token has issuer, audience, nonce and time claims. Its issue time uses seconds.
Do not assume that it can supply Nitro's two millisecond readings.

1. Specify the attestation issuer, accepted workload identity, debug policy, freshness and exact signed bytes.
2. Show how the provider binds the boot digest, key, bundle, nonce and lifetime to its evidence.
3. Establish trusted start and end times, precision and behavior on restart or snapshot restoration.
4. Define a new evidence kind, trust encoding, relation and verifier profile. Publish new feed IDs and cross-provider rejection tests.

Retain shared HTTPS, DSL and ABI rules. Do not map another provider's measurements into Nitro PCR fields.
Wait for a second verified implementation before extracting more shared provider code.

## Gateway and web app

The [SDK](../packages/sdk/src/index.ts) uses Web APIs and Web Crypto.
The service imports `@nanofetch/sdk` through the workspace. Keep the SDK independent of the web app and Cloudflare.

The [Worker](../packages/service/src/cloudflare/worker.ts) handles `/api/*` via Hono, scheduled events, and the `PoolCoordinator` Durable Object.
Run `pnpm dev` to start [the local app](../packages/service/README.md#run-locally).
The [API routes](../packages/service/src/routes/api/index.ts) use D1, private R2, and Cloudflare KV (`PREVIEW_CACHE`) configured from [`nanofetch.config.json`](../nanofetch.config.json).
Collection requires a [pinned release](nitro-operations.md) and the BLS12-381 and Groth16 verifiers.
For hosted collection, use the [VPC Lambda proxy](../packages/tee/proxy/handler.ts) for [collector dispatch](gateway.md#collector-dispatch).
The [fleet Lambda](../packages/tee/fleet/handler.ts) starts and releases temporary provers.

The [Hono app](../packages/service/src/app.tsx) renders Preact pages.
The [client](../packages/service/src/client.ts) hydrates only the islands on the current page.
All pages preload the two local fonts and use native browser navigation.
The browser can prefetch public links on hover and prerender them on press.
The [Preact hover fallback](https://github.com/0xjimmy/preact/blob/3c888ea2328bb995e10578ba35da4b3161b11f07/packages/starter/lib/preact/client/links.ts) uses the same link selector.
Public dynamic pages allow five seconds of browser reuse and fifteen seconds of CDN reuse, with one minute of stale content while the next response loads. Keep searches, custom URLs and authenticated requests out of the cache. Cloudflare bot cookies do not make a public page private.
Start polling only after the browser activates a prerendered page.

- Prerender `/`, `/docs` and each [docs chapter](../packages/service/src/routes/docs/page.tsx). On docs pages, hydrate only the theme switch.
  Keep the header in place during native page transitions. Between docs chapters, move the article and the dither rail together. Keep the chapter list and page outline in place.
  Align each numbered tag with its section and keep it visible until the next tag takes its place.
  Use the same section IDs for the rail and page outline. Respect the browser's reduced motion setting.
- Show public values and trends on `/feeds`. Show the policy hash and schema on `/feeds/:policyHash`. Change the chart and time range in place.
  Switch between the feed list and feed details without animation.
  Show ten public observations per page. Reuse the original time range and limit with each history cursor.
  Show the configured call and public result when a row opens. Opening a row never requests a receipt.
- On `/playground`, show observation times separately from payload timestamps.
  Add a browser verifier worker module when BLS and Groth16 browser verification is implemented.
- Show readiness, feed count and response time on `/status`. Exclude private results and fleet credentials.

Run `pnpm build` to compile Tailwind CSS and run [the Bun build](../packages/service/tooling/build.ts).
Run `bun packages/service/tooling/dither.ts` after changing the rail or spacer pattern to regenerate both pixel masks.
The [SST stack](../sst.config.ts) serves `packages/service/dist/public` with `notFoundHandling: "none"` and `runWorkerFirst: ["/api/*"]`.
The Worker sends dynamic pages and unknown paths to `dist/server/index.js`.

Use Node.js 24 and pnpm for the workspace, CLI, and SST.
Use Bun 1.5 for tests, the web build, and the [dev server](../packages/service/tooling/dev.ts).
The [UI installer](../packages/service/tooling/ui.ts) copies [0xjimmy/preact](https://github.com/0xjimmy/preact) files into `src/ui/`.
Keep React, `preact/compat`, and platform built-ins out of browser and Fetch bundles.
Use the CLI for operations (`pnpm nf keys`, `pnpm nf feeds`, `pnpm nf secrets`, `pnpm nf fleet`).

## Operator configuration

Use [nanofetch.config.json](../nanofetch.config.json) for the CLI and SST.
The [schema](../nanofetch.config.schema.json) describes the file.
The [loader](../scripts/nf/config.ts) also checks references, schedules, and limits across fields.
Run `pnpm check` after edits. Keep credentials in the secret store.

- In `gateway.access`, set API key quotas and separate observation and history prices for each payment method.
  Use [public access terms](api.md#operator-configuration) in Builder.
- Set the cache lifetime, maximum age, clock tolerance, and request deadline in `gateway`.
  Use `gateway.limits` to lower the [policy limits](policy.md#policy).
- Add reviewed policy hashes to `gateway.approvedSources`. The default list approves no policies.
  Each `tracked` entry must refer to a different approved hash in `policyHash`.
  Set `intervalSeconds` for scheduled collection. Omit it for on-demand collection.
- Omit `deployment` to deploy the Worker without Nitro. SST uses `gateway.collectorUrl` or an empty string.
- For Nitro, use the hosted tier and leave `gateway.collectorUrl` empty.
  Set the deployment name, collector, verifier, and prover together. Pin the image, parent, manifest, and release authority.
  See the [complete example](nitro-operations.md#assemble-the-deployment).

### Fleet controls

Use the [Nitro operations guide](nitro-operations.md) to configure a hosted deployment.

- Keep public IPv4 for [outbound access](research/hosting.md#ipv4-and-ipv6) to the current feeds.
  Leave `NANOFETCH_ALLOWED_CIDR` unset. Reject parent API access from outside the proxy security group.
- For Spot provers, allow [one automatic On-Demand attempt per renewal](gateway.md#capacity-loss) by default.
  A Spot-only setting must leave the collector market unchanged.
- Check [host compatibility](research/hosting.md#collector) before accepting a CPU reservation.
  The Arm collector requires a matching AMI, binaries, enclave image and measurements.
  Select the prover runner and instance type independently of the collector architecture.
- Use `autoRegister` to select chains for automatic publication. An empty list disables publication.
  The public session record still supports permissionless registration.
- A private deployment can run the enclave, parent, prover and verifier without the hosted gateway.

## Verifier manifest

Distribute a signed, immutable manifest independently of result responses.
Check the [manifest body schema](schemas/verifier-manifest.schema.json) and the [runtime checks](research/experiments.md#manifest-and-runtime-checks).
Use a SHA-256 digest of its canonical JSON body, excluding signatures, as `manifestDigest`.
Verify the release authority, version, activation interval and revocation state before use.

| Pin | Required fields |
| --- | --- |
| Collector | Evidence kind, release tag, root DER digest, PCRs, image digest, HTTPS bundle digest and deployment ID |
| Session | Key binding, ordered suites, domains, encodings, sizes and digest layout |
| Proof | Circuit digest, compiler, setup transcript digests, proving and verification key digests, codec, public input order, commitments and proof size |
| Consumers | EVM chain IDs and addresses, Solana cluster and program, code and upgrade policy, registry and verification budgets |
| Offline | Rust, Node and browser verifier artifacts, test vectors, trust update source and cutoff rules |

Use `session.keyBinding` and `session.sigSuites` from the [schema](schemas/verifier-manifest.schema.json).
Use `proofs[scheme]` for each verifier. The current scheme is `gnark-groth16-bls12381-pedersen1-v1`.
The parser also accepts the original BLS session and singular `proof` field. Do not supply both proof layouts.
Optional `consumers.stellar` entries pin a network passphrase, contract ID and session signature suite.

Require zero knowledge for private inputs. Reject unknown suites, missing pins, unsupported chains and trailing bytes.
Pin exact root provenance, name constraints and approved PEM bytes. The collector does no live OCSP or CRL fetch.
A compromised HTTPS leaf can remain usable until a trust update or expiry.

## Rotation and migration

| Change | Required action |
| --- | --- |
| Price, schedule, host location or access | Apply configuration. Preserve compatible pins. |
| Policy or output schema | Derive a new policy and feed ID. Reuse a compatible session. |
| New replica, boot, key or renewal | Generate one new proof. Reuse the released circuit setup. |
| Image, provider, root, CA bundle, suite, setup or verification key | Publish a new deployment with matching binaries and verifiers. |
| Changed circuit or commitment layout | Repeat circuit-specific setup and release the resulting keys and verifiers. |
| Another chain | Install a matching verifier and register the same session proof. |

Activate replacements only after testing. Authorize complete sets of pins during overlap.
Preserve retired manifests, trust cutoffs, policy records, sessions and observations for history.
Use a separate origin and database during migration. Test rollback before changing traffic.
Merge the release branch into `main` only after both chains pass the [release tests](#release-tests) with the release artifacts.

## Consistency checks

Repeat these checks after each specification change. The examples test bytes. They cannot establish a valid Nitro session.

- Recompute [policy](examples/policy.json) canonical bytes, request, tuple, hashes and ABI payload. Check duration and source guards.
  Match the [HTTP example](api.md#request-an-observation) to the [observation](examples/observation.json).
- Check the [array example](policy.md#bounded-array-operations) against the original JSON bytes.
  Expect two accepted trades and a single ABI word for `uint128(370)`. Reject the result if all trades fail the filter.
- Check the [Hyperliquid example](policy.md#computed-array-indexes). Expect index `1` and one ABI word for `uint128(6425012500000)`.
  Reverse both arrays. Expect index `0` and the same payload.
- Recompute deployment ID, key hash, boot digest, expiry, two public limbs and receipt digest.
  Match the [session](examples/registration.json) and the 176-byte receipt. Check the signature.
  Reject the incomplete registration record.
- With the example issuance of `1799999999000`, expect expiry at `1800086399000`.
  A valid Nitro leaf that ends at `1800000060000` permits registration one millisecond later.
  Reject live use at session expiry. Verify the original observation in history mode with valid historical trust.
- The example starts at `1800000000100` and ends at `1800000000400`. The cutoff `1800000000250` falls between them.
  Require the cutoff check to pass at `1800000000399` and fail at `1800000000400` and `1800000000401`.
  The trade passes the 30-second guard at collection. An application with a 25-second age limit rejects it at `1800000025001`.
- Check each route, field, error code, time unit, storage key and billing unit against the gateway rules.
  Parse JSON and Mermaid blocks. Resolve document links and anchors.
- Keep trial measurements separate from new wire sizes. Preserve the source CSV files.

## Release tests

**Launch requires both the EVM and Solana.** Block release if either chain fails registration or receipt verification,
exceeds its transaction or execution limits, or lacks test results with the release artifacts.
Operators can still choose where to publish sessions with [`autoRegister`](#operator-configuration).

- **Registration.** Use real Nitro documents from two hosts. Test bad chains, duplicate fields, wrong roots and PCRs,
  altered TTL, swapped limbs, late first registration after leaf expiry, future issuance, exact expiry and renewal.
- **[Enclave time](protocol.md#enclave-time).** Move the Linux clock forward and backward with fixed NSM inputs.
  Confirm that the signed times and session bounds stay unchanged. Test a monotonic timeout separately.
  At boot and at each observation read, simulate an NSM failure and replay an earlier attestation.
  Require the affected operation to abort without a new session or receipt.
  Reject a start before issuance, an end before the start and an end at or after expiry.
  Accept an otherwise valid observation that starts at issuance or ends one millisecond before expiry.
- **Reuse.** Run two policies with different schemas under one session. Generate one proof and register it on both chains.
  Verify the same receipts and ABI payloads on both chains without a second proof. Race two publishers.
  Reject altered timestamps, a substituted key, a different deployment and a mismatched policy.
- **[Renewal](gateway.md#session-renewal).** Race two renewals. Require one pending key and no dispatch to it before verification and storage.
  Retry a failed proof with the same key and evidence. Abandon the candidate and confirm that the current key still signs.
  Switch during a collection. Check the old and new receipts against their assigned keys. Reject a swapped result.
- **[Retirement](protocol.md#key-retirement).** Reject late admissions and a third key while the old key still has work.
  Repeat retirement and replay a command from a previous boot. Check that the replacement still signs.
  Check automatic erasure on last completion, cancellation and expiry. Expiry must abort unfinished work.
  Verify that the original public proof remains available for history.
- **Verification.** Use identical proof bytes on the EVM, Solana, Rust, Node and browser.
  Reject malformed points, changed commitments, wrong signature domains, stale times, revoked keys and historical writes.
  Measure transaction size, gas, compute, memory and verifier load time.
- **[SDK session lookup](protocol.md#sdk-session-verification).** With an empty cache, verify locally without a chain request.
  Repeat with a confirmed match on each supported chain. Expect no local Groth16 check.
  Test local fallback for missing, unconfirmed and unavailable entries. Require a valid proof on fallback.
  Reject conflicting times, incomplete records and a different deployment.
- **SDK cache.** Reuse the session for a second receipt without another lookup. Reject a wrong key hash or signature on both paths.
  Switch to local verification or remove the registry confirmation. Require local proof verification before reuse.
- **[SDK verification by route](api.md#sdk-verification-by-route).** Check the same valid receipt on both paid routes.
  Set the consumer clock to session expiry. Require `verifyLive` to fail without calling `verifyHistory`.
  Accept the historical row if trust covered the observation. Reject it if the trust history is missing.
  Reject an invalid signature or an observation outside the session in both methods.
  Keep a fresh history row out of live state. Confirm that public feed values never enter either verifier.
- **EVM receipts.** Compare the [on-chain G1 message point](protocol.md#evm-receipt-verification) with an independent implementation.
  Change the payload, feed ID and each timestamp separately. Require rejection with the original signature.
  Measure the [full receipt transaction](research/signatures.md#draft-registry-tests) separately from session registration.
- **Solana receipts.** Compare the [program's G1 message point](protocol.md#solana-receipt-verification) with the same reference.
  Repeat the EVM mutation tests. Reject a session account with the wrong address, owner or deployment.
  Record transaction bytes and compute units for registration and for each receipt check.
- **[Solana payloads](protocol.md#solana-payload-transport).** Verify the same receipt with inline, account and reconstructed bytes.
  Require identical decoded values. Reject an invalid slice, altered bytes and a digest alone.
  Test a payload too large for inline delivery using an account. Check the 65,536-byte ABI boundary separately.
  Test the [SDK](#solana-sdk) at the transaction limit and one byte above it. The oversized case must send nothing.
- **Policy.** Compare DSL and ABI vectors across implementations. Test signed division, explicit rounding, checked casts,
  overflow, skipped branches, step 16,384 and the next step. Check TLS, framing, size limits and observation duration.
- **[Source freshness](policy.md#source-freshness).** At observation time `t`, accept trade times `t - 30000` and `t + 1000`.
  Reject either boundary exceeded by one millisecond. Require no signature on failure.
  Reject access to the built-in `observedAtMs` from bindings or outputs. Reject shadowing and a guard that exceeds the remaining budget.
  Supply a conflicting `$.observedAtMs`. Check that guards and the signature use the second Nitro reading.
  Test empty guards, two source timestamps, and a checked timestamp omitted from the payload.
  Change a guard and require a new feed ID. Reject the old receipt under the new policy.
- **[Array operations](policy.md#bounded-array-operations).** Test empty arrays, duplicates, nested calls and read-only access to outer bindings.
  With input `[1,2,3]`, require `fold($, 10, (acc, x) => acc - x)` to return `4`.
  Reject non-arrays, malformed bodies, shadowing, non-Boolean filters and changes to the accumulator type.
  Test an error on the last element. Require no receipt.
- **Array limits.** With 4,095 zeros as the root array, `uint128(fold($, 0, (acc, x) => acc + x))` costs exactly 16,384 steps.
  Four nodes run once and each visit costs four steps. An extra outer cast must fail at the default limit.
  For `fold($.items, true, (ok, x) => ok && x == $.label)`, use identical 65,536-byte strings for the label and each item.
  Eight comparisons consume exactly 1,048,576 bytes. Reject the ninth.
  Test lower operator limits and nested calls that exceed the shared step or byte limit.
- **[Execution limits](policy.md#execution-limits).** Run the same sum over 2,999 zeros with `maxSteps` set to 16,384.
  Lower the limit to 8,192 during collection. The running attempt must finish all 12,000 steps.
  Reuse the result for an eligible buyer without running the DSL again. Reject reuse if access or freshness checks fail.
  Force a new collection with the same input. It must stop before step 8,193, including on retry.
- **Unique search.** Reject empty arrays, zero matches, duplicate matches and non-Boolean tests in `find_index`.
  Reject a missing field after a match. With input `[7,8,9]`, `$[find_index($, x => x == 7)]` returns `7`.
  Require 17 steps for this expression. The search costs 14 steps and the outer lookup costs three. Reject a limit of 16.
- **[Computed indexes](policy.md#computed-array-indexes).** Check literals, bindings and arithmetic at the first and last positions.
  Reject a non-array, an empty array, a shorter target that lacks the selected element, and indexes of
  `-1`, `2**64`, `"1"`, `true` or `decimal(1)`. Require no receipt on failure.
- **[Exact decimals](policy.md#exact-decimals).** Require identical ABI bytes for the quoted, unquoted and scientific price examples.
  Accept a valid unused fraction. Reject a malformed unused number, an implicit fractional cast and `decimal("1e1000000000")`.
  Accept `decimal("10e-78")` and reject `decimal("1e-78")`.
  For decimal arithmetic, let `M = 2^256 - 1`. Adding `M/(M-1)` to itself must yield `M/(2^255-1)`.
  The unreduced numerator can require 513 bits. Reject `(M + 1) - 1` at the addition and `(1/M) / 2` at the second division.
  Keep integer overflow checks at the operand width.
- **[Decimal comparisons](policy.md#exact-decimals).** Test all six operators with the integer on either side.
  Expect `decimal("1.00000000000000001") > 1`, `1 == decimal("1.00")` and `decimal("-0.25") < 0` to pass.
  For response field `x` with value `1.25`, `125e-2` or `"1.25"`, reject `$.x > 1` and accept `decimal($.x) > 1`.
  Reject `"1" == 1`. Require the [array example](policy.md#bounded-array-operations) to accept `total > 0`.
- **[Observation cutoff](api.md#request-an-observation).** Reject missing, zero, negative, fractional and unsafe timestamps.
  Apply the same strict comparison in the gateway and SDK for cache hits and new results.
  Join two buyers to one running collection. Deliver to the eligible buyer while the other waits for a later result.
  Check that a timeout consumes no quota. Reject a changed cutoff under the same idempotency key.
- **HTTP.** Exercise both selectors, missing hashes, simultaneous callers, timeout and disconnect.
  Test equal timestamps across pages, late inserts, cursor changes, optional retry keys and payment replay.
- **[Collector network](architecture.md#collector-network).** Check the deployed rules for zero public inbound ports on both IP families.
  Confirm that only the Lambda security group can reach the parent API and that the stack has no NAT gateway.
  Test authenticated health checks and collection. Reject invalid tokens and unknown routes before forwarding.
  With the private target unavailable, verify that the proxy never contacts the public address.
  Test origin access over IPv4 and, where available, IPv6. Reject private destinations on both.
- **[Archive commit](gateway.md#archive-commit).** Start with an unknown policy. Before settlement, require no lookup, cache hit or history row.
  Fail every purchase. Check that cleanup removes the staged data and preserves the session proof.
  Share one result between two buyers. Test one success and two concurrent successes.
  Require one policy, one observation and one charge per successful purchase. Retry without adding a charge or archive row.
  A new cache hit adds one purchase. A scheduled run alone adds one observation and no purchase.
- **Recovery.** Interrupt settlement after provider confirmation and before the D1 commit.
  Retain pending objects, reconcile once and recover without a second charge. Test rollback and late settlement after expiry.
  Check that only committed rows appear in history and that public feed values exclude proof fields.
- **Operations.** Simulate expired leases, renewal during collection, host loss and chain reorganization.
  Verify scheduled and on-demand operation with automatic publication enabled and disabled.
- **Prover capacity.** Test unavailable Spot capacity and an interrupted Spot prover.
  With `onDemandFallback` omitted or `true`, expect one On-Demand request even after a scheduler restart.
  With `false`, expect none. Check that a successful Spot renewal never starts an On-Demand prover.
- **Speed.** Measure p50 and p95 for ready and cold registration, fresh observations and cache hits separately.
  Report the [five-second p95 target](research/README.md#timing-contract) and the measured result. A miss alone does not block release.
  Compare available CPU and GPU runners with identical public inputs. Verify each proof independently.
  Reject damaged proofs, wrong circuit keys and invalid commitment proofs on every runner.
  Test simultaneous buyers during turnover. Count proof attempts, stored sessions, public transactions and missed collections.
- **Build.** Reproduce both Rust binaries independently. Check the image contents, dependency graph, measurement pins,
  setup transcript, verification key and target-specific adapters. Record test versions and raw results before release.
