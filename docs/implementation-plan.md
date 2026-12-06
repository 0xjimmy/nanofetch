# NanoFetch implementation plan

## Current implementation

The Go package implements direct Nitro evidence v2. Every fetch produces one attestation that binds the result and policy to the measured program. An operator can run a fresh host with the same image. The consumer pins the release measurements, feed policy and HTTPS CA digest.

1. Generate and validate the fixed policy with the policy package.
2. Run the [TEE lifecycle](../packages/tee/README.md#run-the-checks) to restart the enclave, verify cold and cached proofs on hardware, and remove the test stage.
3. Run the [Barretenberg checks](../packages/circuits/README.md) for the observation proof and its certificate-link proofs. The native verifier checks the original Nitro evidence too.
4. Run the [gateway checks](../packages/service/README.md#check-the-gateway) to verify D1 and R2 cache reuse and archive delivery.
5. Qualify proof-only verification before adding an on-chain consumer. Resolve the [constraint diagnostic and application checks](nitro-proof.md#what-the-solidity-verifiers-check).

The former registration and update design below records the v1 work, including the original service and backend research. For current implementation and acceptance criteria, use the v2 specification and package guide. [Current specification](spec.md) · [Go package](../packages/tee/README.md) · [Direct evidence acceptance plan](signed-observation-plan.md)

<details>
<summary>Historical v1 design and original roadmap</summary>

Build a verifiable HTTPS observation in two milestones. First, run a measured Go binary in AWS Nitro and verify its signed result off-chain. Then prove the registration and update statements in Noir with **World Foundation's native ProveKit Spartan/WHIR backend**. The EC2 host runs the native prover outside the enclave. This plan selects the backend. Circuit feasibility, operating costs, and native chain verification still need measurements. [ProveKit v1 workflow](https://github.com/worldfnd/provekit/tree/v1) · [Backend research](proving-backend-review.md)

## 1. What verification establishes

**Claim.** The approved enclave image used the selected CA roots to authenticate the endpoint, sent the specified request, applied the selected transformation, and signed this result. The caller supplies or pins its expected image, policy, parameters, CA hash, and freshness requirements. It checks those expectations against the public commitments.

Nitro attests the running image and its short-lived signing key. Only the measured fetch path may use that key. The enclave performs TLS, HTTP, JSON validation, extraction, and encoding. The circuits authenticate the evidence that this code produced. This is a claim about the upstream response the enclave observed. Its truth depends on Nitro, the approved code, the accepted CAs, and the endpoint. A proof verifier does not replay TLS or independently establish a market price. [Nitro measurements](https://docs.aws.amazon.com/enclaves/latest/user/set-up-attestation.html) · [Nitro attestation validation](https://docs.aws.amazon.com/enclaves/latest/user/verify-root.html)

| Owner | Input and work | Output |
| --- | --- | --- |
| Caller | Select the release manifest, feed definition, parameter values, accepted CA hash, evidence kind, and optional challenge. | Expected policy, request, and signer commitments. |
| EC2 parent | Accept the job, load files by digest, and relay TLS records over a virtual socket and TCP. Restrict the relay to approved public destinations after DNS resolution. | Enclave job result or diagnostic. The parent sees public job inputs and the returned result. |
| Enclave | Check file hashes. Build the request from validated values. Authenticate the server, read the bounded response, apply the feed, and sign only a successful observation. | Canonical result bytes, signature, and key registration evidence. Only the enclave holds TLS and signing keys or the raw response body. |
| ProveKit on the host | Prove the registration once per key lease and the update once per signed observation. All witness bytes come from exported evidence. | Native proofs for two distinct statements. The host needs neither the enclave key nor a TLS transcript. |
| Consumer verifier | Check both proofs, or reuse a verified registration record. Match all public commitments to local expectations and apply CA, lease, time, ordering, and challenge rules. | Accept the typed observation or return a failure. |

### Planned file layout

Start with one pnpm package and one Go module. Add the Nargo workspace when the first signed observation works. The tree shows when each directory earns its place.

```text
package.json, pnpm-workspace.yaml, pnpm-lock.yaml    # root checks and tool versions
packages/
  policies/                       # fixed price policies and pnpm commands
    package.json
    feed-policy.schema.json       # fixed policy format
    feeds/                        # one file per market, pair, and price type
    scripts/                      # generate, verify, fetch CA roots
    test/                         # offline command and CA checks
  tee/                            # one Go module, two deployed binaries
    go.mod
    protocol/                     # validation, hashes, fixed-point extraction, codec
    enclave/                      # entry point in the EIF, NSM, TLS, and signing
    parent/                       # EC2 entry point, job API and vsock-to-TCP relay
    verify/                       # local raw-evidence verifier and command
    build/                        # pinned build inputs, EIF build, measurements
  circuits/                       # milestone two, outside the EIF
    Nargo.toml                    # workspace for the two Noir programs
    registration/{Nargo.toml,src/main.nr}
    update/{Nargo.toml,src/main.nr}
  contracts/{evm,svm}/             # later, measured chain verifier targets
  service/{sdk,gateway,fleet}/     # later, TypeScript workspace package
sst.config.ts                     # first AWS deployment, extended for later targets
```

Keep Go for both binaries so the parent and enclave can reuse byte encodings and build tools. The parent handles transport and jobs. Only the enclave entry point links the signer. Invoke the pinned ProveKit executable on the parent in milestone two. Keep Noir, Nargo, and the Rust-based prover out of the measured image. Add shared Noir code only when both circuits need it. The later gateway keeps Hono, the storage adapters, and the root SST project.

## 2. Shared Protocol Contract (Canonical Commitments, Generic Schema & Wire Budgets)

### Canonical Serialization & Independent Commitments (Domain-Separated SHA-256)
Use the fixed ASCII tags below without a trailing NUL. Define `lp(x)` as a big-endian u32 byte length followed by the bytes of `x`. Use fixed-width digests in composite preimages. Hash CA file bytes verbatim. Use RFC 8785 canonical UTF-8 for the feed JSON and validated parameter object. Limit JSON numeric literals in policies and parameters to integers in the range −(2^53−1) through 2^53−1. Encode wider integers and exact decimals as strings. Reject duplicate JSON keys before canonicalization.

- **`caBundleHash`** = `SHA256(exact raw cacert-YYYY-MM-DD.pem bytes)` — matches `https://curl.se/ca/cacert-YYYY-MM-DD.pem.sha256` 1-to-1 (e.g., `2026-12-03` → `e356a5219f234da64b8589947e3a6f1ed9fc0906358c8d354d804bf3c0ff2f12`).
- **`policyHash`** = `SHA256("nanofetch:policy:v1" || canonicalBytes(feedPolicy))` — commits to the complete feed definition: params schema, request template, response limits, extraction expressions, ordered binary output descriptor, and time policy.
- **`requestHash`** = `SHA256("nanofetch:request:v1" || lp(method) || lp(canonicalUrl) || headersHash || bodyHash || paramsHash)` — pins the exact HTTP request **and all validated extraction selector parameters** (`paramsHash`), preventing multi-instrument collisions on endpoints like Hyperliquid `POST /info` (`metaAndAssetCtxs`).
- **`enclaveCodeHash`** = `SHA256("nanofetch:enclave-code:v1" || nitroRootHash || pcr0 || pcr1 || pcr2 || proofSystemId || keySchemeId)`. Use the SHA-256 digest of the pinned AWS root certificate DER, three indexed 48-byte Nitro measurements, and unsigned 16-bit big-endian scheme IDs. Keep proof system ID 1 reserved for the earlier proof design. Assign proof system ID 2 to native ProveKit Spartan/WHIR and key scheme ID 1 to secp256k1. Pin both circuit verifier artifacts independently in the consumer manifest.
- **`signerConfigHash`** = `SHA256("nanofetch:signer-config:v1" || enclaveCodeHash || caBundleHash)` — composes immutable enclave code with a dated CA bundle in one SHA-256 step.
- **`keyId`** = `SHA256("nanofetch:key:v1" || pubKey64)` where `pubKey64` is the fixed uncompressed 64-byte `secp256k1` public key (`X || Y`, validated on-curve; EVM address derived deterministically via `keccak256(pubKey64)[12:]`).

**URL and parameters.** Fix the scheme, hostname, and port in the feed definition. Permit template values only in declared path segments, query values, or body fields. Use lowercase HTTPS scheme and DNS host, omit the default port 443, and reject user information and fragments. Preserve the query order specified by the template. Reject literal `.` / `..` path segments, ASCII control characters, whitespace, `?`, `#`, `%`, and `\` in path templates, and reject any resolved `.` / `..` path segment. Encode both literal template text and each substituted path segment or query value once as UTF-8 with uppercase percent escapes and use %20 for spaces. Parameter regex `pattern` rules must use the cross-language linear-time anchored RE2-safe subset (`^...$`, bounded quantifiers, no lookarounds, backreferences, or nested ambiguous quantifiers). Reject unknown parameters and out-of-range values. The parent resolves its approved hostname and connects to the exact checked public address. Repeat this check for each connection attempt. TLS still authenticates the hostname from the policy.

**Request subhashes.** Hash the tagged, length-prefixed exact request body bytes, using an empty byte string for an absent body. After substituting validated parameters into a JSON body, serialize it once with RFC 8785. Hash and send those exact bytes. Hash the tagged, length-prefixed canonical JSON of all validated parameters, including defaults and selectors. For headers, hash the tagged length-prefixed canonical JSON of an object of lowercase names and ordered arrays of values. Use the tags `nanofetch:body:v1`, `nanofetch:params:v1`, and `nanofetch:headers:v1` respectively. Derive the HTTP authority and any framing headers from the same validated URL and body. Specify every generated header and final request target in the first wire fixture. Test escaping, empty values, repeated header values, and differing parameter order against an independent encoder.

### Generic Feed Policy & Exact-Decimal Expression Format
One bounded interpreter executes feed expressions with checked fixed-point arithmetic. Expressions cannot loop or recurse. The following fragment illustrates the later multi-instrument feed:

```json
{
  "params": {
    "coin": { "type": "utf8", "maxLen": 16, "pattern": "^[A-Z0-9]+$" }
  },
  "request": {
    "method": "POST",
    "url": "https://api.hyperliquid.xyz/info",
    "headers": { "content-type": "application/json" },
    "body": { "type": "metaAndAssetCtxs" }
  },
  "extract": {
    "idx": "find_index($.0.universe, .name == $coin)",
    "ctx": "$.1[idx]"
  },
  "output": [
    { "name": "coin",            "type": "utf8",  "maxLen": 16, "expr": "$coin" },
    { "name": "markPrice",       "type": "i128",  "scale": 8,   "expr": "dec(ctx.markPx, 8)" },
    { "name": "midPrice",        "type": "i128",  "scale": 8,   "expr": "div_half_even(dec(ctx.impactPxs[0], 8) + dec(ctx.impactPxs[1], 8), 2)" },
    { "name": "fundingRate",     "type": "i128",  "scale": 10,  "expr": "dec(ctx.funding, 10)" },
    { "name": "fundingInterval", "type": "u32",                 "expr": "3600" }
  ]
}
```

- **Supported extraction ops (5 primitives):** path navigation (`$.a.b[0]`), `find_index` / `select_one` (fails unless **exact 1 match**), sibling indexed lookup (`$.1[idx]`), `dec(val, scale)` + checked integer arithmetic (`u128`/`i128`, `+ - * /` with explicit rounding mode & overflow rejection, never floating-point), and `$param` / constants.
- **Supported generic output types (big-endian binary layout in exact `output[]` order):** `u8..u128`, `i8..i128`, `bool` (`0`/`1`), fixed-width `bytes1..bytes32` (including `address` as `bytes20` and fixed IDs like `bytes12` with no length prefix), length-prefixed `utf8`/`bytes` (`u16` len + bytes, bounded by `maxLen`), bounded `list<T>` (`u16` count + elements), and ordered nested `struct`. Decoders must consume `resultLen` bytes exactly with zero trailing bytes.

For `dec(value, scale)`, pad missing fractional digits with zeros. Reject any nonzero digit beyond the requested scale and check the target integer bounds (rejecting negative values when targeting unsigned `u8..u128`). For a division, require a named rounding rule. The example uses nearest-even rounding and rejects a zero divisor. Test positive and negative ties. This supports both signed feeds (e.g. funding rates) and unsigned fixed-layout consumer structs (e.g. `{ address verifier, bytes12 marketId, uint128 sourceTimestamp, uint128 price }` at fixed decimal scale).

### Chain-Neutral Packed `canonicalPayload` & Compressed Circuit Public Inputs
Passed outside the circuit; hashed natively (`payloadDigest = SHA256("nanofetch:payload:v1" || canonicalPayload)`):

```text
Header (181 bytes fixed):
  version: u16 (2B)
  feedId: bytes32 (32B)
  policyHash: bytes32 (32B)
  requestHash: bytes32 (32B)
  caBundleHash: bytes32 (32B)
  observedAtMs: u64 (8B)
  hasSourceTime: u8 (1B, strictly 0 or 1)
  sourceTimestampMs: u64 (8B, 0 if hasSourceTime == 0)
  challenge: bytes32 (32B, all-zero = absent; ObserveRequest rejects an explicit all-zero challenge)
  resultLen: u16 (2B)
Body:
  packedResultBytes: [u8; resultLen]
```

### From caller inputs to circuit inputs

The endpoint and transformation are public through the feed definition. The method, resolved URL, headers, body, and selector parameters are public through the resolved request. The binary identity is public through the approved image measurements. Keep those values and the exact result available to the caller. The circuit interface uses fixed-size commitments so an arbitrary URL or JSON document never needs to become a field element.

| Caller selects or receives | How the verifier binds it |
| --- | --- |
| Approved deployed image | Reproduce the build from a pinned source revision. Publish the binary digest, EIF digest, and expected PCR0/1/2. The verifier uses the authenticated PCRs and pinned AWS root to reconstruct `enclaveCodeHash`. The binary and EIF digests identify build artifacts. A digest supplied by the operator alone cannot attest execution. |
| Target, parameters, transformation and output schema | Recompute `policyHash` from the expected feed. Resolve its template and recompute `requestHash` with all validated parameters. Compare both with the decoded payload, along with the feed ID and version. |
| CA roots | Hash the exact PEM bytes. Check the hash against the accepted CA entry and its time window. Require equality across payload, registration, and expected `signerConfigHash`. HTTPS roots and the AWS attestation root have different roles. |
| Result, timestamps, and challenge | Decode the full canonical payload. Consume exactly `resultLen` bytes. Recompute `payloadDigest`; check source time, observation time, lease, requested challenge, and freshness against the consumer clock. |
| Evidence kind and release | Pin the allowed mode, the profile IDs, and each circuit's verifier artifact digest. Use an explicit `raw-nitro` mode for milestone one. In `native-whir` mode, require verified registration and update proofs or a previously verified matching registration plus the update proof. |

**Worked observation.** The caller selects the spot-trade policy, `symbol=BTCUSDT`, one CA digest, and a fresh challenge. The policy resolves to `GET /api/v3/trades?symbol=BTCUSDT&limit=1` on its approved HTTPS authority. For the saved example, the enclave extracts the literal price `"4.00000100"` and the source time `1499865549590`. The caller decodes the signed result as 400000100 at scale 8. If someone presents the same valid proof for a caller expecting ETHUSDT, the locally derived request hash differs. Changing the price bytes instead changes the payload digest. Both checks reject the observation. Use the fixture clock for this historical example.

### The two Noir statements

Use SHA-256, the exact tag bytes shown below, and big-endian integers. Each proof exposes precisely two public values: the first and last 16 bytes of its digest as unsigned big-endian 128-bit integers, high limb first. Constrain both limbs to 128 bits and to the computed bytes. This packing applies to the selected BN254 scalar field. Declare the two Noir public inputs as u128 and assert equality with the computed high and low limbs. Save the expected public input vector and check its length, order, and values in the pinned native toolchain. A change of field or packing requires a new circuit profile. The native verifier must check the proof and compare its **authenticated public inputs** with the two values computed by the caller.

```text
registrationPublic = SHA256("nanofetch:reg-pub:v1" || pubKey64 ||
                            signerConfigHash || caBundleHash || startMs || endMs)
signedMessage      = SHA256("nanofetch:update:v1" || signerConfigHash || payloadDigest)
updatePublic       = SHA256("nanofetch:upd-pub:v1" || pubKey64 ||
                            signerConfigHash || payloadDigest)
```

**Registration circuit.** The witness is the original Nitro COSE_Sign1 document, certificate chain, and bounded decoding data. The circuit checks the signature on the exact COSE signature structure, protected ES384 algorithm, chain signatures, certificate roles and constraints, and validity at the signed timestamp. Anchor the chain to the selected AWS root. Read PCR0/1/2 at their exact indices, require the SHA-384 measurement profile, and reject debug or zero measurements. Recompute the image and configuration hashes from authenticated fields. Bind the enclave's canonical, on-curve 64-byte public key and its actual CA hash to the registration tag and fixed lease. Set `startMs` to the attested time. Compute `endMs = startMs + leaseMs` with checked u64 addition and `0 < leaseMs <= 3600000`. Return the limbs of `registrationPublic`. The caller supplies its expected measurements and configuration when deriving those limbs.

**Update circuit.** The witness is the registered public key, signer configuration digest, payload digest, and 64-byte signature. Constrain the public key coordinates, signature scalar ranges, and low-S form. Verify secp256k1 ECDSA on `signedMessage`. Return the limbs of `updatePublic` from those same constrained values. The consumer uses the key and configuration from the accepted registration. It hashes the actual payload it will use. A valid update alone establishes a signature under a key. The registration and caller checks give that signature its enclave and feed meaning.

**Witness encoding.** Fix the registration `user_data` layout before collecting the first hardware vector: the registration tag, canonical `pubKey64`, `caBundleHash`, `signerConfigHash`, and u64 lease duration, in that order. Use the fixed registration tag `nanofetch:nitro-reg:v1`. For this profile the 22-byte tag, 64-byte key, two 32-byte hashes, and 8-byte duration total 158 bytes. Require exact length and order. Both verifiers derive the signed configuration hash with the fixed scheme IDs (2, 1) and check equality with its attested value. The host cannot choose the scheme IDs. The evidence kind changes only which checks the caller performs. Use separate tags and fresh nonces for pre-fetch and post-fetch time attestations. Read local measurements from NSM before requesting the final key attestation. This avoids embedding an image's own hash in the image. Use bounded lengths and canonical padding for all witness arrays. Reject duplicate CBOR keys, ambiguous fields, unsupported certificate paths, trailing DER, or lengths above the documented limits. Constrain every offset, padding rule, and parsed value used in a security check to the authenticated bytes. Publish the exact bounds from the supported AWS chain and fixtures.

**COSE and certificate checks.** Parse the entire signed CBOR map from its first byte. Read fields by their structural position and integer PCR index. Verify the ES384 signature on `["Signature1", originalProtectedBytes, emptyExternalAAD, originalPayloadBytes]`. The COSE signature contains 48-byte big-endian `r` and `s`; the certificate signatures use DER encoding. Check issuer links and signatures over the exact signed certificate bytes. Enforce CA and path-length constraints, applicable key usages, certificate validity, and handling of critical extensions. Test the same rules against the Go verifier. [COSE signing structure](https://www.rfc-editor.org/rfc/rfc9052.html#section-4.4) · [COSE ECDSA encoding](https://www.rfc-editor.org/rfc/rfc9053.html#section-2.1)

**Signature rules differ by issuer.** For Nitro and certificate P-384 signatures, accept the full valid ECDSA scalar range, including high-S signatures. For the NanoFetch observation signature, require low-S and encode each scalar as 32 bytes. In both circuits, constrain canonical point coordinates, scalar ranges, and the verification equation, including rejection of the point at infinity. Test both forms of a valid P-384 signature and the low-S-only update rule with independent fixtures. Keep the circuit constraints active when using host-generated witness hints.

### Native proof and chain budgets

A `native-whir` proof uses ProveKit's native verifier key and proof format. Consumers verify the hash-based proof directly with public parameters. Quantum resistance of the proof layer does not extend to Nitro ES384, the observed server certificate chain, the enclave signature, or blockchain authorization. Version and pin each dependency independently. The native verifier has work proportional to circuit size. First qualify the off-chain verifier. For each chain, measure a complete verifier and application transaction before promising support. Report execution gas, calldata, and deployable EVM bytecode. On Solana, measure compute units and the full signed transaction against the required format: 1,232 bytes for legacy/v0 and 4,096 for v1. If the native proof does not fit, record that result. A new transport or wrapper needs its own reviewed design and acceptance policy. [ProveKit design](https://world.org/blog/engineering/provekit-privacy-for-the-real-world) · [Solana transaction formats](https://solana.com/upgrades/larger-transaction-sizes)

### Transparent On-Chain Consumer Policy & Narrow CA Rotation
```text
ConsumerPolicy (immutable / readable on-chain):
  version, feedId
  requestMethod, requestUrl          # Plaintext on-chain; combined with headersHash/bodyHash/paramsHash
  headersHash, bodyHash, paramsHash  # Contract derives exact requestHash at init
  policyHash                         # Hash of the full JSON schema & expression rules
  enclaveCodeHash                    # Immutable H(nitroRoot, PCR0..2, proofSystemId, keySchemeId)
  requiresSourceTime, maxLeaseMs, maxAgeMs, maxSkewMs, zkOnly, allowPostExpiryDelivery
  caAdmin                            # Optional narrow role (set to none/address(0) for permanent pin)

AcceptedCaBundles (updatable ONLY by caAdmin; cannot touch URL, params, schema, PCRs, or freshness):
  caBundleHash -> {
    activateMs, retireMs,            # Half-open window [activateMs, retireMs)
    distrustFromMs,                  # Optional u64. Absent allows all otherwise eligible times. Present zero revokes all.
    signerConfigHash                 # Auto-computed on-chain: SHA256(TAG || enclaveCodeHash || caBundleHash)
  }
  # Emits provenance event: (caBundleHash, signerConfigHash, date "2026-12-03",
  # sourceUrl "https://curl.se/ca/cacert-2026-12-03.pem", activateMs, retireMs)
```

*(Trust transparency note: an on-chain URL records `caAdmin`'s provenance claim; `caAdmin` controls which roots are accepted unless permanently disabled. `curl.se`'s extracted Mozilla PEM omits some browser-imposed CA path/distrust constraints, which consumers opt into when pinning a `curl.se` snapshot.)*

---

## 3. Ordered Implementation Roadmap

### Progress Tracker

- [x] **Bootstrap:** Root `pnpm` workspace (`pnpm@12.23.0`), `sst.config.ts` (SST v4 / `sst@4.17.2`), `tsconfig.base.json`, `.gitignore`, and hello-world empty package scaffolds for `packages/policies` and `packages/tee`.
- [x] **Stage 0. Fixed price policies.** The package ships a static JSON Schema and fixed BTC examples for Binance Spot, Binance Futures, Lighter, and Hyperliquid. The three commands generate a policy, verify its ID and hash, or fetch a verified curl.se PEM bundle. They write results to stdout. The caller owns any files it saves.
- [x] **Stage 1 — Live AWS Nitro EC2 E2E (without ZK proving):**
  - [x] Root SST v4 stack (`sst.config.ts`: private S3 artifact bucket, least-privilege read-only EC2 IAM role + SSM Run Command / Session Manager without `ssm:GetParameter*`, dedicated zero-NAT VPC, canonical caller-CIDR security group, AL2023 Nitro-enabled EC2 instance) + repeatable lifecycle scripts (`scripts/e2e-{check-aws,up,test-aws,status,destroy}.sh`).
  - [x] Go protocol codec/extractor (`packages/tee/protocol`), Nitro enclave binary (`packages/tee/enclave`), EC2 parent job API + vsock-to-TCP public-IP relay (`packages/tee/parent`), standalone `raw-nitro` verifier (`packages/tee/verify`), reproducible EIF build (`packages/tee/build/Dockerfile`), local HTTPS test, and live AWS Nitro hardware check on `c6i.xlarge` (`ap-southeast-2`, non-debug EIF, reproducible PCR0/1/2, live Hyperliquid and Binance observations verified against AWS Nitro Root-G1, and clean teardown).
- [ ] **Stage 2 — Native ProveKit circuits & EC2 proving (`packages/circuits`)**
- [ ] **Stage 3 — Complete feed & interoperability coverage**
- [ ] **Stage 4 — Release artifacts**
- [ ] **Stage 5 — Off-chain TypeScript SDK (`packages/service/sdk`)**
- [ ] **Stage 6 — On-chain verifiers (`packages/contracts/{evm,svm}`)**
- [ ] **Stage 7 — Gateway, safe `@x402/core` payments & passive archive (`packages/service/gateway`)**
- [ ] **Stage 8 — Fleet controller, unified SST v4 deployment & live benchmarks (`packages/service/fleet`, `sst.config.ts`)**

### Stage 0. Workspace, schemas, and fixtures

1. Pin pnpm and Go. Add `packages/policies` and `packages/tee`. The root `pnpm check` validates saved inputs and runs Go tests offline after installation.
2. Write the versioned schemas below. Reject duplicate JSON keys before schema validation, unknown fields in versioned objects, and unsupported operations. Use exact decimal strings where numeric precision matters. Document byte, depth, and operation limits. Use canonical JSON for hashing, independent of file layout.
3. Fetch the dated curl.se PEM and its checksum. Validate the bytes before writing the PEM to stdout. Keep the consumer's accepted CA hashes separate from the policy package.
4. Implement one generic feed. Use the published Binance spot example: require one trade for the validated symbol, convert `"4.00000100"` to `400000100` at scale eight, and preserve its event time. Save the policy, parameters, sample response, canonical payload and expected hashes. Test fixed-length and chunked HTTP with identical body and timestamps. Test a changed URL, requested symbol, and transformation independently. [Feed example](spec.md#feed-definition-and-public-payload)

| Schema | Required fields and checks |
| --- | --- |
| Feed | Version, feed ID, typed parameter bounds, HTTPS request template, header/body policy, HTTP limits, extraction and selection rules, ordered typed output and scale, time policy, and TLS group requirements. Resolve one canonical authority for TLS, HTTP, and request hashing. |
| CA registry | ID, date, SHA-256, source URL, checksum URL, certificate count, status. Consumer CA activation, retirement, and distrust policy remain independent of provenance. |
| Observe request | Version, expected feed ID and policy hash, validated parameter map, expected CA hash, requested evidence kind, optional 32-byte challenge. Reject arbitrary destination overrides. Resolve input files from the selected policy. |
| Success | Evidence kind, exact canonical payload, registration public fields, key ID, and evidence. Use lowercase hex for digests and standard padded base64 for opaque evidence and payload bytes in JSON. A raw response includes the signature and raw key attestation. A native proof response carries an update proof and either its registration proof or an unambiguous reference to a verified record. Use a tagged union. Keep signed bytes separate from optional decoded display fields. |
| Registered signature | Later release option. Require a verified registration record or proof, a canonical signature over the update message, and explicit consumer opt-in. The raw preview instead verifies the Nitro document directly. |
| Failure | Stage and stable code, with the upstream status only when available. No signed payload or proof. Never include upstream body bytes. |
| Release manifest | Protocol and scheme IDs, digest encodings, source and build inputs, approved PCRs and AWS root fingerprint, supported evidence kinds, and test vector digests. The proof release adds exact compiler and ProveKit revisions, circuit sources, bounds, profile parameters, public input order, and independent digests of prover and verifier artifacts for each circuit. |

### Stage 1. Signed observation on real Nitro

1. Build the Go enclave and EC2 parent. The parent exposes `/health`, `/registration`, and `POST /observe`. Start one warm Nitro-capable EC2 instance with root SST and a private S3 bucket for immutable policy and CA inputs. Restrict endpoint access to the test caller and scope the instance role to read the required files. The parent passes file bytes over vsock. S3 has no role in the live TLS stream.
2. Load and hash the actual policy and PEM. Generate the ephemeral key inside the enclave, request registration evidence, and pin the bundle for that key's lease. Bind each request to one immutable key and CA configuration before the first time check. At rotation, direct new requests to the new configuration. Let in-flight requests under the old configuration finish only within their original lease. Retire the key material when its last user releases it. Test a rotation during a slow fetch and another at lease expiry.
3. Validate parameters and build the request. Obtain a nonce-bound Nitro timestamp before a fresh TLS 1.3 handshake. Authenticate the hostname and certificate path against the pinned roots at that time. Enforce any required negotiated hybrid group. Read one complete uncompressed HTTP 200 under a deadline. Verify a second nonce-bound timestamp, extract and encode the result, enforce timing, then sign. Keep the signer callable only from this successful path.
4. Return a raw result to a caller that requested raw evidence. Ship a local command that validates Nitro's chain and signature, checks PCRs and attested bindings, verifies the observation signature, then applies the caller's policy. A raw observation is test input for later proving. It becomes a native proof response only after both statements pass actual proof verification.
5. In Go, validate UTF-8 before decoding JSON, preserve number tokens, and require EOF after the single top-level value. Set the TLS verification clock from the nonce-bound pre-handshake timestamp and disable session resumption. Reproduce the image measurements from two clean builds. Verify a live result on another machine with independently pinned inputs. Switch to a second accepted CA bundle and confirm that the key changes, the image measurements match, and the old CA policy rejects the result. Save exact evidence with a fixture verification time. Measure cold start, warm latency, and enclave CPU/RAM. Exclude mock NSM code from the deployed image.

| Failure stage | Required cases |
| --- | --- |
| `input` | `invalid_params`, `policy_hash_mismatch`, `ca_hash_mismatch`, `invalid_ca_bundle` before connecting. |
| `network` | `connect_failed`, `connect_timeout`, `relay_closed`. A relay error alone cannot identify a certificate error. |
| `tls` | `untrusted_chain`, `hostname_mismatch`, `certificate_expired`, `handshake_failed`. Fail before sending HTTP. |
| `http` | `upstream_status` including a 503, `invalid_framing`, `body_limit`, `read_timeout`. Reject redirects, compression, conflicting length, and truncation. |
| `transform` | `duplicate_key`, `field_missing`, `wrong_type`, `match_count`, `overflow`. Reject invalid or ambiguous data after a valid HTTP response. |
| `time` | `stale_source`, `duration_exceeded`, `lease_expired`. Test the instant of expiry. |
| `enclave` | `attestation_unavailable`, `nonce_mismatch`, `signing_failed`. Reject partial success. |

Also test a negotiated TLS group outside the feed policy, a backwards Nitro timestamp, an inexact decimal, and a missing required event time. Validate each input, success, and diagnostic fixture against its schema. Use deterministic fixtures for failures that cannot be forced reliably against the live feed. Record which tests used hardware. Host errors are unsigned diagnostics. The detailed preview procedure gives the AWS acceptance checks. [Signed observation procedure](signed-observation-plan.md)

### Stage 2. Native ProveKit circuits and verification

1. Create the Nargo workspace. Start with ProveKit's supported v1 line, whose examples use Noir `v1.0.0-beta.26`. Pin an exact release commit, the Noir revision it expects, Rust toolchain, lockfiles, WHIR parameters, transcript hash, and zero-knowledge mode. Nargo checks source and unit tests. From each circuit package, run the compatible ProveKit CLI to prepare prover and verifier artifacts, prove a witness, and verify the native proof. Pin the verifier artifact digest separately for each entry point. [Upstream v1 instructions](https://github.com/worldfnd/provekit/blob/v1/README.md)
2. Implement the update relation first. Check support for every required opcode on the pinned compiler and backend. The [inspected ACIR translator](https://github.com/worldfnd/provekit/blob/893f6d5866d52124e12c4a90a71c0f4d625f083b/provekit/r1cs-compiler/src/noir_to_r1cs.rs#L640-L863) lacks a direct secp256k1 ECDSA handler. The [v1 translator](https://github.com/worldfnd/provekit/blob/v1/provekit/r1cs-compiler/src/noir_to_r1cs.rs) also handles SHA-256 compression directly and rejects unsupported black-box operations. Use a reviewed, fully constrained implementation compatible with that backend. Test valid and invalid signatures and measure constraints. If it cannot meet the requirements, record the blocker and keep the raw milestone usable.
3. Before building the full registration circuit, prove and verify a real Nitro P-384 signature over SHA-384 with the pinned backend. Measure constraints, peak RAM, and time with the enclave allocation active on EC2. Then add the signed COSE bytes, the bounded certificate path, and the PCR, CA, key, and lease bindings. Measure the complete relation again. Compare each accepted and rejected fixture against the native raw verifier. A host-provided success flag never satisfies a circuit constraint.
4. Integrate proving as a bounded host job. Use one private working directory per job, pin the executable and artifact digests, enforce time and memory limits, and remove temporary witness files on completion. Store completed registration proofs by profile, verifier artifact, key, configuration, and lease. Publish only a complete verified result. A repeated job must never mix two observations, challenge values, or key leases.
5. Present a valid proof paired with a different caller request, result, registration, or verifier key and require rejection in each case. Confirm that both limbs are public and checked by the native verifier integration. Measure proof and key sizes, peak RAM, cold and warm proving time, and independent verification time with enclave resources reserved. Registration must leave enough of the one-hour lease for retry and use. Report measured values and any unmet targets.

### Stage 3. Complete feed and interoperability coverage

Add Binance spot and futures, perpetual prices and signed funding for Binance, Lighter and Hyperliquid, and a custom JSON feed. Cover negative funding with an interval, nested structs, integers above 2^53, and identical HTTP bytes with different selected instruments. Run all cases against the same policy vectors and codec. Preserve the shared negative suites below.

### Stage 4. Release artifacts

Publish source and build inputs, configuration manifests, reproducible measurements, circuit artifacts, native verifier parameters, and hashes. Save accepted registration and update proofs from two independent operators. Keep integrity checks for distribution, including verifier-key pinning. Native Spartan/WHIR uses transparent setup. A proof verifier still needs a trusted copy of the intended circuit artifact.

### Stage 5. Off-chain SDK

Implement the TypeScript request builder, canonical hashers, and payload decoder. Use the native verifier first. Pin the expected SHA-256 of each `.pkv` before loading it. Parse the proof once and check the public input vector from that same proof against the locally computed vector. Reject an incorrect length or any differing value, even if the backend reports a valid proof. Exercise repeat verification on one service instance.

Qualify the TypeScript binding separately. The inspected v1.0.2 WASM entry point accepts JSON proof bytes and returns a success status. Test binary CLI artifacts, any necessary format conversion, and authenticated public input equality end to end. Use the same positive and negative fixtures in both runtimes before claiming SDK support. [Pinned WASM entry point](https://github.com/worldfnd/ProveKit/blob/v1.0.2/tooling/provekit-wasm/src/verifier.rs)

Verify both proofs and enforce the same consumer policy as the reference command. Cover exact large integers, CA windows, lease checks, ordering, and challenges.

### Stage 6. On-chain verifiers

Qualify native EVM and Solana verifiers separately. Start with a real saved proof and an independent off-chain result. Measure contract size, complete transaction bytes, gas or compute, supported client formats, and remaining space for the application action. Claim support only for a tested format and chain. Keep Solidity/Foundry and Solana Pinocchio/Mollusk/LiteSVM for consumers. Preserve permissionless key registration, immutable expiry on duplicate registration, explicit signature-mode opt-in, CA rotation, checked chain time, and atomic challenge consumption. If a native target exceeds limits, retain it as an open release requirement. A future chain adapter that uses public-key recovery must specify the recovery identifier in its own encoding and check the recovered key against the registration.

### Stage 7 — Gateway, Safe `@x402/core` Payments & Passive Archive (`packages/service/gateway/`)
1. Implement shared Hono core (`app.ts`):
   - `GET /v1/policies` — feed catalog, `policyHash`, schemas, pricing, active `enclaveCodeHash`/`signerConfigHash`, dated `curl.se` CA links + SHA-256, and VKs/registration evidence.
   - `POST /v1/observe` — pluggable auth/payment (`free`, `api-key + quota`, direct `@x402/core` integration **never** using default middleware that settles `202 Pending`), coalescing by `(policyHash, requestHash, signerConfigHash, updateMode, challenge)` independently of buyer purchase records, hot cache, and cold-start `202 Pending` + retry hint.
   - `GET /v1/archive` — passive lookup by `(policyHash, requestHash, observedAtMs)` returning immutable record IDs (supporting multiple operators in the same ms) and re-checking current `distrustFromMs` cutoffs on delivery; every live observation archives both signature and update proof while the EC2 parent is warm so offline reads need zero prover compute.
   - `GET /v1/purchases/:id` — payer-authenticated idempotent retrieval of result + settlement receipt, reconciling uncertain facilitator settlements before retrying.
2. Wire thin AWS adapters (DynamoDB conditional writes + cache/index, S3 proof objects) and Cloudflare adapters (Durable Objects single-writer coalescer/purchases, KV hot cache, R2 proof objects, D1 index).

### Stage 8 — Fleet Controller, Unified SST v4 Deployment & Live Benchmarks (`packages/service/fleet/`, `sst.config.ts`)
1. Implement scoped AWS fleet controller managing preprovisioned Nitro-enabled EC2 instances (tag-scoped `StartInstances`/`StopInstances`, `DescribeInstances` on `*`, authenticated Cloudflare caller verification, `minHosts >= 0`, `maxHosts`, `idleTimeout` drain).
2. Complete root `sst.config.ts` supporting `gatewayTarget = "aws" | "cloudflare"` (single migration owner for Cloudflare Durable Objects, upgrade-tested against existing purchase/archive state).
3. Run live E2E acceptance tests and publish instance types, two Nitro time reads per fetch, cold boot time, registration proof time, warm request latency, and measured cost.

---

## 4. Component Invariants & E2E Test Requirements

### A. Policies, CA Registry & Protocol Encoding (`packages/policies/`, `packages/tee/protocol/`)
- **Invariants:**
  - Every hash purpose has a distinct domain tag and version; request subhash inputs use the length prefixes specified in section 2; policy JSON uses deterministic serialization (RFC 8785) with exact decimal strings.
  - `requestHash` binds `method`, `url`, `headers`, `body`, **and all validated extraction selector parameters** (`paramsHash`).
  - `caBundleHash == SHA256(exact raw cacert-YYYY-MM-DD.pem bytes)` matching `curl.se`'s dated `.sha256`; floating `cacert.pem` URLs are never fetched at build or runtime.
  - Binary output encoding is big-endian fixed-order and consumes `resultLen` bytes exactly; expression evaluation is bounded, loop-free, float-free, and rejects overflow or non-exact matches.
- **Test requirements:**
  - Cross-language parity (Go, TS, Solidity, Solana Pinocchio) on all launch feeds, negative funding rates with interval, nested structs, and values `> 2^53`.
  - **Hyperliquid collision suite:** same `POST /info` URL with different bodies yields distinct `requestHash`; identical HTTP bytes (`metaAndAssetCtxs`) selecting `BTC` vs. `ETH` yields distinct `paramsHash`/`requestHash` and cannot cross-satisfy cache or verifier checks.

### B. Go enclave (`packages/tee/enclave/`)
- **Invariants:**
  - Ephemeral private key, TLS session keys, and raw HTTP responses stay strictly inside enclave memory; retired keys are cleared after all in-flight uses end.
  - Fails closed at boot if `cacert.pem` has any invalid PEM block or zero certs; `caBundleHash` is immutable for the key's lease.
  - Only the authenticated fetch-and-extract path can invoke the signer; no generic signing RPC exists.
  - TLS hostname, HTTP authority, and signed request derive from the same validated values; fresh full TLS 1.3 handshake per fetch (checking negotiated hybrid KEX if required by policy), validating certs strictly against the bound CA bundle, hostname, and `t1`.
  - Two fresh `/dev/nsm` attestations with verified random nonces per fetch (`t1` pre-handshake, `t2` post-body); enforce `t2 >= t1` and `t2 - t1 <= maxRequestDurationMs`; registration attestations use a distinct domain tag from fetch timestamps.
  - Strict HTTP/1.1 framing accepts only uncompressed `200`, no redirects, exact `Content-Length` or complete chunked framing (ending cleanly without hanging on keep-alive), enforces stalled-read deadlines, and rejects dual/conflicting framing headers, truncation, trailing bytes, or size/chunk/framing caps before extraction.
  - Streaming JSON walker rejects duplicate object keys, depth/work breaches, missing required fields, wrong types, 0 or `>1` selector matches, decimal scale mismatch, and `i128` overflow identically across both framing modes.
  - Event-time feeds require `sourceTimestampMs` and validate age/skew against `observedAtMs` before signing; caller `challenge` is bound into the signed payload.
- **Test requirements:**
  - Same sample response over `Content-Length` vs. chunked framing yields identical canonical payload bytes across launch venues and the custom JSON feed.
  - Negative suite: HTTP 302, gzip, dual `Content-Length` + `Transfer-Encoding`, truncated chunk, oversized body, stalled read timeout, duplicate JSON key, 0 or 2 selector matches, missing event time, overflow, and `t2 - t1 > maxRequestDurationMs` all fail with zero signature emitted.
  - Reproducible build check: clean `.eif` builds yield identical `PCR0`/`PCR1`/`PCR2` and exclude dev mock NSM tags.

### C. Native circuits and EC2 proving

- Test both relations in section 2 on the same pinned ProveKit profile as the independent verifier. Compare the accepted public limbs byte for byte. Reject swapped limb order, values outside the 128-bit range, substituted keys or configurations, a changed verifier artifact, a wrong proof type, and modified proof bytes.
- Registration must reject an untrusted chain, invalid or expired certificate at attestation time, wrong COSE algorithm, wrong registered public key, incorrect PCRs, debug mode, excessive lease duration, and a fetch-time attestation supplied as registration.
- Run the raw verifier and the registration circuit against a substituted Nitro root and a non-CA intermediate. In a historical test, check a valid document after its leaf certificate expires. Validate that certificate path at the signed attestation time, then apply the selected live or historical policy separately.
- The update circuit must reject off-curve keys, zero signature scalars, and high-S signatures. The consumer must reject different payload bytes, feed, URL, selector, CA, challenge, and observation time even when given a valid proof for another request.
- Measure hardware resource use and compare results from two operators. Failing the proof step returns a proof-stage error. Return `stage=proof` with `prove_failed`, `prove_timeout`, or `verification_failed`. Only return `native-whir` success after verification. A retry uses the original saved evidence and never extends its lease.

### D. On-Chain & Off-Chain Verifiers (`contracts/{evm,svm}/`, `service/sdk/`)
- **Invariants (identical across EVM, Solana, and TS SDK):**
  - The registry verifies the registration proof against its approved circuit artifact and stores the authenticated key, configuration, CA digest, lease, and proof profile. A duplicate preserves the original expiry. Each consumer checks the stored profile, circuit identity, and signer configuration against its own policy before accepting an update.
  - Default mode is **ZK update only**; direct signatures require explicit consumer opt-in and canonical low-S `secp256k1` verification over the identical tagged preimage.
  - Verifier derives `payloadDigest` and the 2-limb circuit public inputs natively from stored state + raw `canonicalPayload`; requires exact match on `version`, `feedId`, `policyHash`, `requestHash`, `caBundleHash`, and `payload.caBundleHash == registeredKey.caBundleHash`.
  - CA windows enforce `[activateMs, retireMs)` and `distrustFromMs` (if a cutoff exists, reject `observedAtMs >= distrustFromMs`; an existing cutoff can only move earlier): live checks validate at `observedAtMs` and `nowMs`; historical checks validate at `observedAtMs` under the latest published cutoff. Narrow `caAdmin` can only rotate CA bundles (auto-recomputing `signerConfigHash`) and can never mutate `enclaveCodeHash`, `policyHash`, `requestHash`, or mode/freshness bounds; `caAdmin = none` permanently locks the bundle.
  - Observation lease always enforces `startMs <= observedAtMs < endMs` (strict `<`). Default live policy also enforces `startMs <= nowMs < endMs`; optional post-expiry delivery policy still requires in-lease `observedAtMs` plus age/CA checks.
  - Clock skew defaults to `0`, applies `min(feedSkew, consumerSkew)`, clamps allowed future timestamps to age `0`, and **never extends a key lease**. Checked chain-seconds → ms conversion.
  - Reject an invalid source-time flag, a nonzero source timestamp with an absent flag, or a flag inconsistent with the feed. Use checked time arithmetic.
  - Event-time feeds require and bound `sourceTimestampMs` and `observedAtMs` (ordering by `sourceTimestampMs`); fetch-time feeds bound and order by `observedAtMs`. Zero denotes an absent challenge. For a single-use action, the consumer issues a fresh challenge bound to the intended caller and action. It consumes that challenge once in the same transaction as the action. Publishing the challenge in an archive grants no authority to use it.
- **Test requirements:**
  - **Cross-target parity E2E:** Same saved registration proof, ZK update proof, and direct signature from two independent operators verify identically on EVM, Solana, and TS SDK within the measured gas, compute, and full transaction limits of each supported target format.
  - **Negative parity suite (all 3 targets):** substituted param/body/selector (`requestHash` mismatch), substituted `caBundleHash`, tampered native WHIR proof or substituted verifier key, direct sig sent to ZK-only consumer, `observedAtMs == endMs`, just-before-expiry delivered just-after-expiry under both live policies, skew boundary violations, missing source time when `requiresSourceTime == true`, older timestamp replay, and reused challenge.
  - **CA lifecycle E2E:** Rotate external `curl.se` bundle with unchanged circuit VKs (opted-in consumer accepts; pinned-old rejects); test embedded bundle update requiring new PCRs; verify archived proof remains valid after key expiry until retroactive `distrustFromMs` invalidates it.

### E. Gateway, Payments, Passive Archive & SST Infra (`service/{gateway,fleet}/`, `sst.config.ts`)
- **Invariants:**
  - Coalescing & hot cache share work ONLY when `(policyHash, requestHash, signerConfigHash, updateMode, challenge)` match (different challenges or Hyperliquid instruments never collide) AND the observation passes caller verification before delivery.
  - Payments use `@x402/core` directly, gating settlement strictly on a durably stored verified result (never settling `202 Pending` or errors); purchase records bind payer, authorization, price, network, request identity, and result digest; settlement intent is persisted before calling the facilitator and reconciled on uncertain replies; receipt retrieval is payer-authenticated.
  - Live proof generation passively archives `(recordId, canonicalPayload, enclaveSignature, updateProof, registrationEvidence, versionIds)` indexed by `(policyHash, requestHash, observedAtMs)` (supporting multiple records per ms); historical reads re-apply current `distrustFromMs` cutoffs while EC2 provers are scaled to zero.
  - Fleet controller authenticates callers, tag-scopes `StartInstances`/`StopInstances` over preprovisioned Nitro EC2 instances within `[minHosts, maxHosts]`, and drains active jobs before `idleTimeout` stop.
- **Test requirements:**
  - **Dual-template E2E (both `gatewayTarget="aws"` and `gatewayTarget="cloudflare"`):**
    - Scale-from-zero (`minHosts = 0`): cold request triggers wake-up, returns `202 Pending` with **zero** payment settlement, succeeds once warm; warm path returns directly.
    - Concurrency: N matching requests share 1 proof job; distinct `challenge` or distinct Hyperliquid `coin` requests execute separate jobs.
    - Payment crash recovery: simulate crash **after external facilitator settlement and before local receipt write** → retry reconciles the same authorization without double-charging and returns result + receipt.
    - Offline archive: stop all EC2 provers (`0` hosts), verify historical lookups (including same-ms multi-operator records and updated `distrustFromMs` rejection).
    - Policy catalog & upgrades: `GET /v1/policies` matches `packages/policies/` and active `curl.se` CA provenance; test SST upgrade against existing Durable Object / DynamoDB state.
    - Benchmark report: publish instance types, two Nitro time reads per fetch, cold boot time, registration proof time, warm latency, and measured cost.

</details>
