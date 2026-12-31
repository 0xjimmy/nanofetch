# Session registration and signed observations

[Architecture](architecture.md) · [Policy](policy.md) · [HTTP API](api.md) · [Verifier manifest](implementation.md#verifier-manifest)

One Nitro session creates a BLS12-381 key and an ML-DSA-65 key. One Groth16 proof certifies their commitment and lifetime.
The same proof works on every target in the deployment. The enclave signs each observation with both keys.

The byte layouts below define the review vectors. Freeze the backend proof encoding after the
[interoperability tests](research/backends.md). Never accept a beta or trial proof under this format.

## Identifiers

Use unsigned big-endian integers, checked arithmetic and raw bytes. `u64` occupies eight bytes.
Times ending in `Ms` use Unix milliseconds in `1..2^53-1`. Durations use the stated unit.
`||` joins bytes without padding. `K` means Keccak-256. Each digest has 32 bytes.
Use ASCII tags without a terminator. Use [canonical JSON](policy.md#policy) for the policy.

```text
H(tag, fields...) = SHA256(ASCII("nanofetch:" + tag + ":v1") || concat(fields))

schemaHash  = K(ASCII(canonicalTupleSignature))
policyHash  = H("policy", JCS(policy))
requestHash = SHA256(exactHttp11WireBytes)
specId      = H("spec", schemaHash, policyHash, requestHash)

rootHash     = SHA256(nitroRootDER)
caHash       = SHA256(exactHttpsBundlePem)
deploymentId = H("deployment", releaseTag:32, 1:u16, rootHash, PCR0:48, PCR1:48, PCR2:48, caHash)
feedId       = H("feed", deploymentId, specId)
single-keccak256: keyHash = K(publicKey)
keyset-v1: leaf[i] = K(ASCII("nanofetch:key:v1:") || ASCII(suiteId[i]) || publicKey[i])
           keyHash = K(ASCII("nanofetch:keyset:v1") || leaf[0] || leaf[1])
```

- The canonical policy commits to `time.maxRequestDurationMs` and every [guard](policy.md#source-freshness).
  Changing a guard changes `policyHash`, `specId` and `feedId`. It requires no new session.
- Evidence kind `1` identifies Nitro ES384. The release assigns a unique 32-byte tag before the image build.
  Pin the tag in the image. Pin the resulting measurements and verifier separately in the manifest.
- The consumer derives `feedId` from its expected policy and trusted deployment. It can precompute this value.
  Never take it from the gateway. The HTTP API uses `policyHash`.
- The same policy can run under another deployment. Its policy hash stays the same. Its feed ID changes.
  Renewal preserves the feed ID. Each release tag identifies one approved combination of image, circuit and setup.

The manifest fixes the binding and suite order. For two keys, use `bls12381-g1-min-sig-v1` first and `ml-dsa-65-v1` second.
A single suite uses the original `single-keccak256` binding. The circuit takes only the resulting 32-byte commitment.
The proof scheme does not change the deployment ID.

## Boot credential

Set `sessionTtlSeconds` in service configuration. The default is **86,400 seconds (24 hours)**.
The deployment pins `maxSessionTtlSeconds`. Use 86,400 as the default cap.
A service can select a shorter lifetime. A longer cap requires a deployment that accepts it.
Neither the caller nor the transaction sender can change the signed lifetime.

```text
boot(ttlSeconds, bundle):
    require 0 < ttlSeconds <= maxSessionTtlSeconds
    require SHA256(bundle) == pinnedCaHash
    reserve one of two key slots atomically or fail
    secrets, publicKeys = generateFreshKeysFromEnclaveEntropy()
    keyHash = bindKeys(pinnedBinding, pinnedSuites, publicKeys)
    data = H("boot", releaseTag, pinnedCaHash, keyHash, ttlSeconds:u32)
    q = readNitro(data)
    deploymentId = deriveDeployment(releaseTag, q.rootHash, q.PCRs, pinnedCaHash)
    issuedAtMs = q.timestamp
    expiresAtMs = checkedAdd(issuedAtMs, 1000 * widen(ttlSeconds))
    sessionId = H("register", deploymentId, keyHash, issuedAtMs:u64, expiresAtMs:u64)
    retain secrets and immutable session fields only in enclave memory
    return encoded public keys, q, ttlSeconds
```

The enclave creates a fresh key for each session. [Renewal](gateway.md#session-renewal) runs in the same enclave.
Never seal, copy or export the secret.

### Key retirement

- Limit each enclave to **two session key sets**, including a pending replacement or a key finishing earlier collections.
  Never evict the current key to make space. If boot fails, erase any new secret and release its slot.
- `retire(keyHash)` closes that key to new collections immediately. Repeat calls have no effect.
  Erase the secret automatically when the last admitted collection ends. If none remain, erase it immediately.
- At expiry or loss of trust, abort outstanding work for the affected key and erase its secret.
  On shutdown, erase all secrets. Release a slot only after erasure.
- Retirement does not revoke existing receipts. Keep the public session record and proof. Apply the
  [live and historical verification rules](#verification).

### Registration proof

The external prover receives the boot evidence. The circuit must enforce all of these checks.

1. Verify the [Nitro document and chain](#nitro-validation). Bind `issuedAtMs` to the signed timestamp.
2. Require a 32-byte nonce, `public_key = null` and the exact boot digest in `user_data`.
   Use the same release tag, bundle digest and key hash throughout.
3. Derive the deployment ID from the signed measurements, authenticated root, tag and bundle digest.
4. Range-check the positive TTL, times and sum. Compute the expiry and session ID exactly as above.
5. Expose the session ID as two range-checked 128-bit public integers, high half first.
   The verifier reconstructs both limbs from its own deployment ID and the supplied key hash and times.
   It enforces the deployment cap and a whole number of seconds.

The private witness contains the evidence and bound fields. It excludes the signing secret.
The proof certifies a key hash. A verifier that uses a public key must check its encoding and hash.
The measured program enforces key generation and custody. The circuit has no policy, schema, buyer, chain or observation input.

The prover uses gnark Groth16 over BLS12-381. It checks the complete certificate path in each session proof.
An empty cache must suffice to verify the session with the pinned manifest.
The verifier checks the declared proof length, point encodings, public limbs and every required commitment and proof of knowledge.
The manifest fixes the transcript and codec. Reject any mismatch. See the [interoperability tests](research/backends.md#a-why-start-with-gnark).

### Nitro validation

Use the [AWS validation procedure](https://docs.aws.amazon.com/enclaves/latest/user/verify-root.html)
with the explicit certificate time rule below. These bounds describe the proposed Nitro release.

1. Limit the document to 16,384 bytes and signed `Sig_structure` to 4,591 bytes.
   Limit each DER certificate to 1,024 bytes and signed certificate body to 896 bytes. Bound nesting.
2. Parse COSE_Sign1 with protected ES384, empty unprotected headers, empty external data and a 96-byte signature.
   Accept the bounded indefinite map used by Nitro. Reject duplicate keys, unknown security fields, malformed lengths and trailing bytes.
   Verify original signed bytes.
3. Require the pinned root, three ordered intermediates and signing leaf. Bind the root key to its DER digest.
   Check canonical DER, issuer names, path length, Basic Constraints, Key Usage and critical extensions.
   Check P-384 points and scalars, four certificate signatures and the document signature with SHA-384.
4. Check every certificate, including the root, at the **signed issuance time**.
   Require `notBefore <= issuedAtMs <= notAfter` for each. Apply the pinned revocation rules.
5. Require SHA-384 measurements and nonzero 48-byte PCRs 0, 1 and 2. Compare the resulting deployment ID with the trusted one.

AWS describes a current-date certificate check. This design checks historical validity at issuance.
A leaf can expire during a live session. Its expiry does not shorten the TTL or prevent late first registration.
The proof gives no independent evidence of when the document first appeared.
A compromised issuer could backdate evidence. Apply independent trust cutoffs and reject revoked releases or keys.

### Enclave time

Only verified Nitro Security Module (NSM) attestations supply `issuedAtMs`, `startedAtMs` and `observedAtMs`.
Use the boot attestation for issuance. For each new observation, read the NSM twice.
Read it before the TLS handshake and again after extraction and ABI encoding.

- For each `readNitro(data)`, generate a fresh 32-byte nonce inside the enclave.
  Verify the [Nitro document](#nitro-validation) using its signed timestamp for certificate checks.
  Check the exact nonce, `user_data = data`, null public key and local identity before using the timestamp.
- If a read fails or verification fails, abort that boot or observation. Never issue a session or sign a receipt from a failed read.
  Never substitute a cached timestamp, the Linux system clock or a time supplied by the parent.
- A local monotonic clock may enforce operational timeouts. Use the signed NSM times for session bounds and observation duration.

## Sign an observation

For `collect(keyHash, policy)`, admit the collection and take a reference to that key in one operation.
Serialize admission with retirement. Reject an unknown, expired or retired key. Never substitute another key.
Keep the same session through both Nitro readings and signing. Release the reference on success, failure or cancellation.

```text
signObservation(session, policy, bundle):
    p = validatePolicyAndBundle(policy, bundle)
    require p.caHash == session.caHash
    feedId = H("feed", session.deploymentId, p.specId)
    start = readNitro(null).timestamp
    require session.issuedAtMs <= start < session.expiresAtMs
    payload, env, peerPath = fetchAndEncode(p, start)
    end = readNitro(null).timestamp
    require peerPath.covers(start, end) and end < session.expiresAtMs
    checkDuration(start, end, p.time.maxRequestDurationMs)
    checkGuards(p.program, env, end)
    message = H("receipt", session.id, feedId, start:u64, end:u64, K(payload))
    signatures = signWithBothKeys(session.secrets, message)
    return {payload, keyHash: session.keyHash, startedAtMs: start, observedAtMs: end, signatures, signature: signatures[BLS]}

checkDuration(start, end, maxRequestDurationMs):
    require 0 < start <= end and end - start <= maxRequestDurationMs
```

Before signing, require `issuedAtMs <= startedAtMs <= observedAtMs < expiresAtMs`.
Run [all policy guards](policy.md#source-freshness) against the exact `end` timestamp in the receipt. Never sample a third time.
If the session expires during [collection](policy.md#https-request), discard the result.
Both [observation attestations](#enclave-time) stay inside the enclave. Only the boot document goes to the external prover.
The HTTPS certificate path must cover the observation interval.
Abort on any failure. Never expose a method that signs a caller-supplied digest or payload.

### Receipt encoding

Both suites sign the same 32-byte message. Use pure FIPS 204 ML-DSA-65 with the 20 ASCII context bytes
`nanofetch:receipt:v1`. Use a 1,952-byte public key and a 3,309-byte signature. Get fresh NSM entropy for each signature.
Only the [test vector](../packages/tee/tests/vectors/dual-key-v1.json) uses 32 zero bytes for signing randomness.

For the BLS receipt, use the BLS basic scheme, G1 signatures and G2 public keys. Hash the raw 32-byte message to G1.
Use [RFC 9380](https://www.rfc-editor.org/rfc/rfc9380.html#section-8.8.1) with the exact BLS domain
`BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_`.
The protocol does not support aggregate signatures or aggregate public keys.

| Field | Bytes | Encoding |
| --- | ---: | --- |
| `keyHash` | 32 | Session key commitment |
| `startedAtMs` | 8 | First time |
| `observedAtMs` | 8 | Second time |
| `signature` | 128 | G1, `x || y` |

The four fields occupy **176 bytes** before JSON or ABI framing. Send the ABI payload separately.
The session lookup returns the 256-byte G2 key in `x.c0 || x.c1 || y.c0 || y.c1` order.
Use [EIP-2537](https://eips.ethereum.org/EIPS/eip-2537) field encoding for both points.
Each coordinate has 16 leading zero bytes and a canonical 48-byte field element.
Reject wrong lengths, noncanonical fields, infinity, invalid points and wrong subgroups.
Convert explicitly at library boundaries. The Groth16 proof has its own codec.

## Verification

The SDK exposes two methods that call one internal verifier. Both use the caller's expected policy and pinned trust settings.
Pass `{ sigSuite, proofScheme }` to each method. Select one pinned suite or a nonempty list of distinct pinned suites.
Check each selected signature. The gateway requires both signatures.
The [requested route](api.md#sdk-verification-by-route) selects the method for API calls.

- `verifyLive` uses the current manifest and the consumer's clock. A failed live check returns an error.
  Never fall back to `verifyHistory`.
- `verifyHistory` uses the archived manifest and trust history. It checks session validity during the observation.
  It makes no claim about current freshness.

```text
verify(result, expectedPolicy, manifest, mode, now, limits):
    require mode in {live, history}
    feedId, schema = deriveExpected(expectedPolicy, manifest)
    s = verifiedSession(manifest, result.keyHash)
    require bindKeys(pinnedBinding, pinnedSuites, s.publicKeys) == result.keyHash
    require s.issuedAtMs <= result.startedAtMs <= result.observedAtMs < s.expiresAtMs
    require trustAllows(manifest, result.keyHash, s.issuedAtMs, result.startedAtMs, result.observedAtMs)
    values = decodeCanonicalStruct(schema, result.payload)
    checkDuration(result.startedAtMs, result.observedAtMs, expectedPolicy.time.maxRequestDurationMs)
    message = receiptDigest(s.id, feedId, result.startedAtMs, result.observedAtMs, result.payload)
    require every selected suite verifies its signature over message
    if mode == history: return historical(values)
    require trustAllowsLiveUse(manifest, result.keyHash, now)
    require s.issuedAtMs <= now < s.expiresAtMs
    if limits.observedAfterMs is present:
        require result.observedAtMs > limits.observedAfterMs
    require withinConsumerTimeLimits(s, result, now, limits)
    return live(values)
```

- Derive `s.id` with the [registration digest](#boot-credential). Never accept an asserted ID.
  Recheck the public key hash, signature, trust and times on every use, including cache hits.
- Recompute the [receipt message](#sign-an-observation) from the verified session, expected feed ID, signed times and payload.
  Every verifier, including each on-chain consumer, must derive the G1 message point from that digest.
  Never substitute a caller-supplied digest or point for this calculation.
- For [live API requests](api.md#request-an-observation), the gateway checks each buyer's cutoff separately.
  The SDK must pass the caller's original `observedAfterMs` in `limits`. Other consumers can set their own cutoff.
  The enclave signs `observedAtMs` independently of the cutoff. One receipt can satisfy several requests.
- The measured enclave enforces source timestamp guards at collection. Verifiers bind the expected program through `feedId`.
  They never infer a timestamp from an ABI field name or rerun the program.
  An application that needs source freshness at use must check the selected payload field before it acts.
- For live use, bound future skew and observation age against the consumer clock.
  A consumer can require a younger key or more remaining lifetime.
  Apply replay protection before any state change. Track the last accepted observation time per logical stream across key rotations.
  Require a strict increase for latest-value writes. A retry cannot update signed times.
- For history, verify registration even after expiry. Check authenticated trust intervals and any later revocation with its effective cutoff.
  Reject unknown trust history. Never use a historical result to update live state, even during an active session.

### SDK session verification

The SDK verifies Groth16 locally by default. It makes no chain request unless the caller configures a trusted registry.
The gateway always verifies the proof before it stores the session.

1. Look up the verified session by `manifestDigest` and `result.keyHash`. Reuse a matching entry under the same trust settings.
2. On a miss, fetch the complete [session record](api.md#result-and-session-lookup). Require the pinned deployment and requested key hash.
   Validate the [public key encoding](#receipt-encoding), session times and lifetime cap. Recompute the full commitment and compare it with `result.keyHash`.
3. If the caller configured a registry, read the entry for that hash on the pinned chain and deployment.
   A confirmed entry must match both `issuedAtMs` and `expiresAtMs`. Reject a conflict. A match replaces only the Groth16 check.
4. Without a confirmed entry, verify the [registration proof](#registration-proof) locally.
   Use the pinned verification key, codec and reconstructed public inputs.
   This rule covers an unavailable registry and a missing or unconfirmed entry.
5. Cache the session only after verification. Scope entries verified through a registry to that chain and registry.
   Discard them if confirmation is lost. Never reuse them for local-only verification.

## On-chain use

NanoFetch requires a registry and a receipt verifier on both the EVM and Solana.
Use one registry per deployment on each chain. Both chains verify the same session proof, receipt and ABI payload.
Preserve those bytes across all transport methods. Each application must meet its chain's transaction and execution limits.

Both chains verify the BLS signature. For `keyset-v1`, supply the ML-DSA leaf after the BLS public key.
The consumer recomputes the BLS leaf and the full commitment. This check does not verify the ML-DSA signature.

Both registries store only `issuedAtMs` and `expiresAtMs` for each `keyHash`.
The EVM stores both `uint64` values in one mapping value slot. The mapping key is a 32-byte digest.

```text
register(keyHash, issuedAtMs, expiresAtMs, proof):
    checkBoundsAndCap(issuedAtMs, expiresAtMs)
    require issuedAtMs <= chainTimeMs < expiresAtMs and allowedByCurrentTrust()
    id = sessionDigest(pinnedDeploymentId, keyHash, issuedAtMs, expiresAtMs)
    require verifyGroth16(pinnedVK, high128(id), low128(id), proof)
    old = sessions[keyHash]
    require old is empty or old == (issuedAtMs, expiresAtMs)
    if old is empty: sessions[keyHash] = (issuedAtMs, expiresAtMs)

consume(result, publicKey, sibling):
    require bindBlsKey(pinnedBinding, publicKey, sibling) == result.keyHash
    times = sessions[result.keyHash]
    require times exist
    use times, publicKey and the pinned deployment as the verified session
    verify result in live mode against the consumer's fixed policy and limits
    enforce application replay rules and update state
```

Anyone can submit a valid proof. Registration never resets the clock. A contract can expose a read-only lookup.
Before submitting, read the registry. Skip the transaction if the stored times match. Reject conflicts.
A receipt check uses the registry entry and never runs Groth16 again.
On the EVM, convert `block.timestamp` from seconds to milliseconds before comparing times.
A caller supplies the public key in calldata unless the consumer already has it. A hash alone cannot verify a signature.
Register the session separately on each chain. Each consumer requires confirmation on its own chain.

### EVM receipt verification

The [EIP-2537](https://eips.ethereum.org/EIPS/eip-2537) map operation takes a field element.
The contract must perform the complete [RFC 9380 hash to G1](https://www.rfc-editor.org/rfc/rfc9380.html#section-8.8.1) on-chain.

1. Expand the raw 32-byte receipt digest to 128 bytes with `expand_message_xmd`, SHA-256 and the [receipt domain](#receipt-encoding).
2. Split the result into two 64-byte big-endian integers. Reduce each modulo the BLS12-381 base field prime.
3. Map each field element to G1 with `BLS12_MAP_FP_TO_G1`. Add the two points with `BLS12_G1ADD`.
4. Check the signature with `BLS12_PAIRING_CHECK` using the derived point and the session public key.
   Reject a failed call, malformed output or a false pairing result.

### Solana payload transport

The consuming program supplies one read-only byte slice (`payload: &[u8]`) to the Rust verifier.
Use the same verifier for all three sources.

- **Inline.** Pass the complete ABI payload in the instruction data.
- **Account.** Read the payload from an existing or temporary account. Check the offset and length before taking the slice.
  The application manages account creation, uploads and cleanup. Keep payload storage separate from the session registry.
- **On-chain values.** Reconstruct the exact [canonical ABI bytes](policy.md#output-and-time) from values available to the program.

Enforce the [payload limit](policy.md#policy) on the slice. Decode and hash the same bytes.
Use only the values returned by verification. Never accept a caller-supplied payload hash in place of the bytes.
Changing the transport requires no new receipt, signature or session proof.

### Solana receipt verification

1. Derive the session account address from the pinned deployment and `keyHash`.
   Check the account address, owner and immutable session times.
2. Apply the [live verification rules](#verification) to the [supplied payload](#solana-payload-transport).
   Compute `K(payload)`, the receipt digest and the RFC 9380 G1 point in the program.
   Use the [same domain and canonical bytes](#receipt-encoding) as the EVM verifier.
3. Verify the BLS signature with the session public key. Reject a failed operation or an invalid signature.
   Apply the replay checks before updating consumer state.
