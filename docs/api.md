# HTTP API

[Architecture](architecture.md) · [Policy](policy.md) · [Receipt format](protocol.md#receipt-encoding) · [Gateway](gateway.md)

One API origin selects a deployment. Send JSON in UTF-8. Encode bytes as lower-case hex with `0x`.
Use integer Unix milliseconds for all timestamps, including request cutoffs.
Reject duplicate fields, unknown parameters, unsafe integers and malformed encodings.

The [TypeScript SDK](../packages/sdk/src/index.ts) uses the same origin as the [API handlers](../packages/service/src/routes/api/index.ts).
The local service simulates payments and receipts. It cannot verify Nitro registration proofs.

## Routes

| Route | Access | Response |
| --- | --- | --- |
| `GET /api/access` | Free | [Enabled methods, quotas and prices](#public-access-terms) |
| `POST /api/observe` | Paid per result | One signed observation |
| `GET /api/history` | Paid per page | Signed observations in a time range |
| `GET /api/sessions/{keyHash}` | Free | One public key, registration proof and session fields |
| `GET /api/policies/{policyHash}` | Free | One stored canonical policy |
| `GET /api/feeds` | Free | Tracked policy hashes, schemas and collection intervals |
| `GET /api/feeds/summary` | Free | Tracked feeds with up to 48 recent public values each |
| `GET /api/feeds/{policyHash}/series` | Free | UTC chart buckets for a numeric feed |
| `POST /api/preview` | Free | Unsigned JSON response for an approved Builder request |
| `GET /api/feeds/{policyHash}/latest` | Free | Latest tracked value |
| `GET /api/feeds/{policyHash}/history` | Free | Page of tracked values |
| `GET /api/health` | Free | Service readiness without operator details |

Each feed lists its output fields in Solidity ABI order. For example, `{"name":"price","type":"uint128"}` declares one field.
The [policy](policy.md#output-and-time) adds an `expr` to each field. The EVM and Solana use the same encoded struct.

The SDK can map a name to a policy. The API accepts no feed name.
Public value routes show tracked observations immediately after the [archive commit](gateway.md#archive-commit).
Each row contains only `payload` and `observedAtMs`.
Omit signatures, key references, registration proofs and links to private objects.
A public read never starts collection or wakes a host.

### Builder preview

Send a JSON object with `method`, `url` and, for an approved read-only POST, the exact `body` string.
The gateway matches the complete request against the [preview sources](../packages/service/src/catalog.ts).
It builds a new request with fixed headers. It does not forward incoming headers, credentials or redirects.
The preview handler accepts up to 8 KiB of input. The catalog sets the response size and timeout.

Success returns `{data, fetchedAtMs}`. A failure returns `{error}` with a message string.
The gateway can reuse a successful preview for up to 24 hours. The key includes the method, exact URL with query and body.
A preview never creates an observation, verifies a policy or starts a purchase.
For other requests, paste JSON in Builder to inspect fields locally.

### Public chart data

The summary returns an array of `{feed, items}` objects. Each list of values starts with the newest observation.
For a series, send `from`, `to` and `bucket` in milliseconds. Use a positive bucket width.
The range includes `from` and excludes `to`. It can span up to 30 days and 180 bucket widths.
The response contains `items` in ascending order. Each item has `time`, `open`, `high`, `low` and `close`.
The bucket start is a multiple of the width since the Unix epoch. A range can intersect two partial buckets.
The gateway omits empty buckets. The chart uses the displayed units of the feed and only the observations in the range.
Use raw payloads for exact arithmetic.

### SDK verification by route

The SDK selects the [verification method](protocol.md#verification) from the requested route.
The response cannot change that choice.

| Route | SDK action |
| --- | --- |
| `POST /api/observe` | Call `verifyLive(result, session, limits, options)` with the original `observedAfterMs`, including on cache hits and retries. |
| `GET /api/history` | Call `verifyHistory(result, session, options)` for each signed row, even if the session is still active. |
| Public feed values | Use neither method. These rows have no receipt. |

If live verification fails, return the error. Never retry the result as history.

## Request an observation

Send exactly one full `policy` or one 32-byte `policyHash`. Always include `observedAfterMs`.
The two allowed body shapes are `{policy, observedAfterMs}` and `{policyHash, observedAfterMs}`.
The full form contains the [policy object](examples/policy.json) directly.

```http
POST /api/observe HTTP/1.1
Content-Type: application/json
X-API-Key: <credential>

{"policyHash":"0x6e2f214bc019d2d1bb1685631dba3beccefa12254b96323c6bc7ff048e1d5c44","observedAfterMs":1800000000250}
```

- Resolve a hash from the policy cache and then permanent storage. An unknown hash returns `404 POLICY_NOT_FOUND`.
  The SDK can retry with the full policy. Bind a new payment authorization if the signed request changes.
- Require `observedAfterMs` in the [timestamp range](protocol.md#identifiers) `1..2^53-1`. The cutoff is absolute and exclusive.
  The gateway and SDK must check **`result.observedAtMs > request.observedAfterMs`** against the signed result.
- The enclave records `observedAtMs` after extraction and ABI encoding. Collection can start before the cutoff.
  Check session validity and service limits separately. Clock skew never lowers the cutoff.
- To limit the age of data reported by the origin, use [policy guards](policy.md#source-freshness).
  A cache hit preserves the original guard result. Include the source timestamp in the payload if you need to check its age again.
- Cached, in-progress and new collections use the same rule. To ask for a newer observation, send the last
  verified `observedAtMs` as the next cutoff. Keep the original cutoff on retries of the same purchase.
- Use one long HTTP request. Return `200` with the result or a terminal error.
  A timeout returns `504`. The client needs no job ID, polling route or read token.

## Result and session lookup

```text
Result = {payload, keyHash, startedAtMs, observedAtMs, signature, signatures}
Session = {deploymentId, keyHash, publicKey, publicKeys, issuedAtMs, expiresAtMs, registrationProof, registrationProofs}
```

For dual sessions, `publicKeys` and `signatures` map suite IDs to hex bytes. The singular fields repeat the BLS entries.
The `registrationProofs` map uses the proof scheme ID. The singular proof repeats the gnark entry.
Reject conflicting copies. The [single-key example](examples/observation.json) omits the maps.
The gateway selects the signing key internally. Callers cannot request a specific key.
Always use the returned `keyHash`. A cached result can still carry the previous key's signature after [renewal](gateway.md#session-renewal).
The [example session](examples/registration.json) omits the proof deliberately. It tests rejection of an incomplete lookup.

1. Resolve the expected policy and deployment locally. Derive the policy hash before requesting a result.
2. Check the SDK's verified session cache. On a miss, fetch `GET /api/sessions/{keyHash}` for the public key, times and proof.
   The SDK [verifies registration locally by default](protocol.md#sdk-session-verification).
   If you configure a trusted registry, a confirmed entry with matching times can replace the local Groth16 check.
3. For every result, recompute the pinned key commitment and verify the selected [receipt signatures](protocol.md#verification).
   Check the schema, timestamps and consumer limits.
   For a live request, compare the signed observation time with the cutoff saved by the caller.
   A consumer can set a maximum key age or minimum remaining lifetime locally.
4. For [on-chain use](protocol.md#on-chain-use), anyone can submit the registration proof and session fields.
   The registry stores only the two timestamps for each key hash. Supply the public key unless the consumer already has it.

## History

```text
GET /api/history?policyHash=<hash>&from=<ms>&to=<ms>&limit=100&cursor=<opaque>
```

- Require `policyHash`, `from` and `to`. Use `from <= observedAtMs < to` and `from < to`.
  The public history route takes the hash from the path and the same remaining parameters.
- Omit `cursor` for the first page. The maximum and default `limit` are 100 rows.
  Reject limits outside `1..100`. A service can also stop before a response byte limit.
- Return `{items, nextCursor}`. Order by `observedAtMs` and then observation ID, both descending.
  Pin the first page's archive sequence and continue after the last returned row.
  Bind the opaque cursor to the route, hash, range, limit and snapshot. Reject invalid or changed cursors.
- Use `nextCursor: null` at the end. A known policy with no matches returns an empty page.
  Paid history charges once per successful page, including an empty page.
- Read stored records only. Reuse the session lookup for all matching receipts.
  A [verified historical result](#sdk-verification-by-route) can outlive its session. It makes no claim about current freshness.

## Public access terms

Call `GET /api/access` without credentials or query parameters. The Worker returns JSON with
`Cache-Control: no-store`. It returns `503` if the terms are missing or invalid.
The following example enables API keys and x402. An absent method is disabled.

```json
{
  "version": 1,
  "methods": {
    "api": { "units": 100, "windowSeconds": 3600 },
    "x402": {
      "observation": {
        "asset": "USDC", "network": "eip155:84532", "amount": "10000",
        "recipient": "0x1111111111111111111111111111111111111111", "expiresInSeconds": 120
      },
      "historyPage": {
        "asset": "USDC", "network": "eip155:84532", "amount": "25000",
        "recipient": "0x1111111111111111111111111111111111111111", "expiresInSeconds": 120
      }
    }
  }
}
```

- `api` gives the quota per key per window. Each successful observation or history page costs one unit.
  The response excludes key IDs, credentials and remaining balances.
- Each enabled payment method (`x402` or `mpp`) sets both prices independently.
  Use USDC on Base (`eip155:8453`) or Base Sepolia (`eip155:84532`).
  Encode the amount in millionths of a USDC as a positive uint256 decimal string without leading zeros.
- `expiresInSeconds` limits the challenge lifetime from issuance. Use the actual expiry in the authorization.
  If the response omits the public recipient, obtain it from the challenge. Check the recipient before signing.

In Builder or the SDK, call `parseAccess(await response.json())` from `@nanofetch/sdk` after checking the HTTP status.
Save `authorizationTerms(access, "x402", "observation")` with the purchase.
Compare it with the same selection in fresh terms before authorization. A disabled method throws.
Get new authorization if the method, product, selected quota or any selected price field changes.
A history price change alone leaves observation terms unchanged. Bind the origin, normalized request,
actual recipient and expiry separately. Never reuse an expired authorization.

### Operator configuration

Set `gateway.access` in [nanofetch.config.json](../nanofetch.config.json). Include at least one method.
Omit a method to disable it. Use both `observation` and `historyPage` for each payment method.
The CLI and SST use [loadConfig](../scripts/nf/config.ts) to validate the same file.
SST and local Wrangler set the Worker JSON binding `NANOFETCH_GATEWAY_CONFIG` from `gatewayConfig(config)`.
The `/api/access` route publishes only the access format version and public terms from `config.access`.
The route reports terms. It does not collect payment or enforce quotas.

See [operator configuration](implementation.md#operator-configuration) for approval, schedule, and deployment settings.

## Access and payment

Use exactly one enabled method on a paid route. Keep credentials out of URLs and origin requests.
Send `Cache-Control: private, no-store` on personalized responses.

| Method | Request | Success |
| --- | --- | --- |
| API key | `X-API-Key` | One quota use |
| x402 | `Payment-Signature` | `Payment-Response` |
| MPP | `Authorization: Payment …` | `Payment-Receipt` |

Charge each successful logical request once, including a cache hit or shared collection.
One page costs one unit, independent of its row count. Exclude rejected requests and failed work.
The first successful purchase or scheduled collection makes an observation available to history.
An unpaid request alone creates no permanent policy or observation. Session proofs remain available independently.
Reconcile an uncertain settlement before any retry. See [delivery](gateway.md#delivery-and-recovery).

`Idempotency-Key` is optional on both paid routes. The SDK creates one per logical purchase and reuses it on retries.
Scope it to the buyer and bind it to the normalized request, price and access method.
For observations, the normalized request includes `observedAfterMs`.
Return `409` for a conflicting reuse. An identical retry returns the original outcome without a new charge or timestamp.
A fresh purchase needs a new key. Without the header, two API-key calls are separate purchases.
Always deduplicate signed payment authorizations, even if the header changes or is absent.

## Errors

Return `{error: {code, message}}`. Exclude provider internals and raw evidence.

| Status | Conditions |
| --- | --- |
| 400 | Invalid request, policy, cutoff, range or cursor |
| 401 / 402 / 403 | Missing credential, payment required or denied operation |
| 404 | `POLICY_NOT_FOUND`, `SESSION_NOT_FOUND`, untracked policy or missing latest value |
| 409 | Conflicting idempotency key or payment reuse |
| 413 / 429 | Size limit or rate limit |
| 502 / 503 | Upstream or verification failure, unavailable capacity or pending payment reconciliation |
| 504 | Deadline exceeded |
