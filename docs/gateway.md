# Gateway and fleet

[HTTP API](api.md) · [Verification](protocol.md#verification) · [Operator configuration](implementation.md#operator-configuration)

A request belongs to one buyer. A collection can serve several requests.
A session can serve several collections, including different policies.

| Component | Owns |
| --- | --- |
| Cloudflare Worker | Admission, access, policy resolution, verification and HTTP delivery |
| D1 | Policy and session indices, observations, purchases, leases and publication state |
| Private R2 | Staged inputs and results, archived observations and session proofs |
| Durable Object per pool | Capacity, wake requests, host health and collection dispatch |
| Scheduled trigger | Renewal, recovery and optional collections |

## Local gateway

The [Worker](../packages/service/src/cloudflare/worker.ts) sends `/api/*` through Hono to the [API handlers](../packages/service/src/routes/api/index.ts), backed by D1, private R2, KV (`PREVIEW_CACHE`), and the `PoolCoordinator` Durable Object under Wrangler.
The web app reads public feed data through [`@nanofetch/sdk`](../packages/sdk/src/index.ts).
The [initial D1 migration](../packages/service/migrations/0000_init.sql) defines the archive, purchase, and job tables.
Without `gateway.collectorUrl` or cryptographic verifiers configured, collection and verification fail closed (`503`). The sections below specify the full hosted gateway.

## Admission

1. Authenticate and rate-limit the caller. Check the price, quota or signed payment before dispatch.
   Bind network, asset, recipient, amount, request and expiry to the authorization.
2. Validate the full policy or resolve its hash. Recompute the canonical digest on every load.
   Cache stored policies for `policyCacheTtlSeconds`. A cache expiry triggers a durable lookup.
   Keep new inline policies private to the job until the [archive commit](#archive-commit).
3. Check both forms against the [fixed policy limits](policy.md#execution-limits) and current admission rules.
   Allow only approved public hosts, paths, query fields, methods, headers and outputs.
   Reject ambiguous encodings, credentials, trust overrides and caller code. Permit only read-only POST rules.
4. On every connection to a policy origin, check the resolved IPv4 or IPv6 address.
   Reject private, loopback, link-local, reserved and metadata addresses.
   Connect to that address. Preserve the policy hostname for TLS.
5. Freeze the policy, deployment, trust manifest, sharing group, price, authorization and deadline.
   Bind `observedAfterMs` to each live purchase. Keep it outside the policy and the shared work key.
   For API keys, reserve one quota unit atomically with request creation. Resolve retries before reserving again.

## Select work

```text
workKey = H("work", feedId, manifestDigest, H("scope", UTF8(sharingGroup)))

observe(request):
    r = admitOrResume(request)
    if r.hasOutcome: return replay(r)
    a = latestArchivedObservation(r.workKey)
    if eligible(r, a, nowMs()): return settleAndDeliver(r, a)
    attachToCompatibleJobOrEnqueue(r)
    waitForDeliveryOrDeadline(r)

eligible(r, a, now):
    if a is absent or a.workKey != r.workKey: return false
    require authorized(r, now) and now < r.deadline
    if not validLiveObservation(a, r.pins, r.serviceLimits, now): return false
    return a.observedAtMs > r.observedAfterMs
```

- Keep [execution limits](policy.md#execution-limits) out of `workKey`. A change to those limits leaves shared work and cached observations available.
  For each buyer, recheck current access, policy, trust and freshness before delivery. Never rerun the DSL on a cache hit.
- Serialize attachment and dispatch. Group equal work keys. Buyers with different cutoffs can join a running collection.
  Evaluate the signed observation time separately for each buyer. A stricter cutoff must never delay eligible buyers.
- If a result misses a buyer's cutoff, skip settlement for that buyer and wait for a later result within the original deadline.
  Return `504` at the deadline. Recheck the cutoff, observation age, clock skew and session before delivery.
  The enclave checks [source freshness](policy.md#source-freshness) once during collection.
- Buyers can share collection costs. They retain independent deadlines and charges.
  Different work keys can share a session. Never key session creation by the policy or work key.
- History and public reads bypass the collection queue. Scope a history purchase to the page and frozen row IDs.

## Collector dispatch

Use the [hosted collector network](architecture.md#collector-network) for internal calls.
The Worker calls the regional API Gateway endpoint over HTTPS with a service bearer token.
Keep buyer credentials and payment headers at the Worker.

- Use the [Lambda proxy](../packages/tee/proxy/handler.ts). Allow only `GET /health` and `POST /observe` on the parent.
  The Lambda uses HTTP inside the VPC. Both the proxy and the parent must check the service token.
  Reject missing or invalid credentials before forwarding the request.
- Use internal `POST /observe` for the [collector commands](implementation.md#interfaces) `boot`, `activate`, `collect` and `retire`.
  The gateway builds each command from the current lease, replica, boot and session generation.
  Never accept a command or key selector from a public `POST /api/observe` request.
- Select the private parent address and port from deployment configuration. A caller or policy cannot set the proxy target.
  Never follow redirects or retry through the parent's public address.
- For the temporary prover, require a signed job ticket on `GET /prover/health` and `POST /prover/prove`.
  Forward each request to the fixed prover address without the prefix. Replace the bearer token with the prover credential.
- Return the bounded response to the Worker within the job deadline. Verify a complete result before delivery.
  A proxy failure follows the [job recovery rules](#delivery-and-recovery). A cache hit skips collector dispatch.

## Job execution

```mermaid
flowchart TD
    Q[Queued collection] --> L[Acquire lease]
    L --> S{Ready session with enough time?}
    S -->|No| B[Boot or renew and prove once]
    B --> V[Verify and store session]
    V --> K[Select active key]
    S -->|Yes| K
    K --> F[Collect and sign]
    F --> A[Verify and stage privately]
    A -->|Scheduled run| T[Archive once without charge]
    A -->|Each buyer| D[Check eligibility and settle]
    D -->|Success| C[Archive once and record purchase]
    C --> R[Deliver to this buyer]
    D -->|Unknown| U[Reconcile before retry]
    D -->|Failure| X[Release unused quota]
```

1. Claim a bounded lease with a conditional update. Increment the generation on each new attempt.
   Require the job ID, generation, current state and unexpired lease on every collection callback and job commit.
2. Bind the attempt to the replica, boot generation, active session generation and `keyHash`.
   Dispatch only if demand or a schedule remains and the key has enough lifetime for the complete observation.
   Apply the current execution limits at each dispatch, including retries. Keep them fixed until that attempt ends.
3. Require the returned `keyHash` to match the attempt, even if another key is now active.
   Verify the stored session and full signature against local pins and the exact job policy.
4. Confirm the private R2 writes for the result and any new policy. In D1, attach their references to the current job.
   Finish collection without inserting archive rows. Reject stale callbacks.
   A scheduled run can [archive immediately](#archive-commit). Process each attached buyer independently.
5. A client disconnect releases its waiter. Cancel unneeded queued work.
   Finish active collections for remaining buyers or schedules. Preserve any pending settlement.

## Delivery and recovery

Keep the HTTP request open during collection. Persist work independently of the connection.
Budget collection, verification and settlement within the configured deadline.

- Before charging, freeze the result or page. Recheck every live request. Retry an expired live result once
  only if the deadline and authorization permit it. A history page uses its original snapshot.
- For API keys, consume the quota hold in the [archive commit](#archive-commit).
  For external payments, claim the authorization once and save the frozen result reference before contacting the provider.
  Confirm settlement before recording success. Keep the provider call outside the D1 transaction.
- Treat interrupted settlement as unknown. Query provider status by authorization ID before resubmission.
  Require idempotent settlement and status lookup. Return `503` while unresolved or `504` at the deadline.
  If the provider succeeded but D1 did not commit, recover the same purchase without charging again.
  Recheck eligibility before fulfillment. Reverse a charge if the service could not fulfill its terms.
- On definite failure release unused quota once. Replaying a successful purchase returns its original bytes.
  The buyer still checks freshness. An old retry cannot request another collection.

### Archive commit

The first successful purchase or a verified scheduled run puts an observation in the archive.
Use one atomic D1 transaction per purchase or scheduled run. Reference the confirmed R2 objects in place.
Bind each claim to its frozen item. For a collection, the item includes the verified policy and result references.

```text
commit(claim, item):
    atomic D1:
        require matchesFrozenItem(claim, item)
        if claim.completed: return claim.savedOutcome
        require currentClaimFor(claim, item)
        if claim.kind == scheduled: require authorizedSchedule(claim, item)
        else if claim.kind == apiKey: consumeReservedUnitOnce(claim)
        else: require confirmedPaymentFor(claim)
        if item.fromCollection:
            require verifiedStage(item)
            insertOrMatchPolicy(item.policyHash, item.policyRef)
            insertOrMatchObservation(item.observationId, item.resultRef)
        if claim.kind == scheduled: finishSchedule(claim)
        else: recordSuccessfulPurchase(claim, item)
```

- Reject conflicting bytes and roll back the transaction. Assign the archive sequence only on first insertion.
  Return the paid result only after commit. A cache hit or history page adds only a purchase.
- Each buyer needs a successful purchase to receive the signed result. One failure cannot undo another buyer's success.
  A scheduled run creates no purchase. A buyer sharing that run still pays for delivery.
- Exclude staged records from policy lookup, cache hits, history and public feeds.
  Keep them while any job, purchase or reconciliation needs them. Remove unclaimed objects after all claims resolve.
  Never delete an object referenced by the archive.

## Storage invariants

Keep the following logical records. A deployment namespace separates trust and data across releases.

| Record | Unique key within its scope | Stored content |
| --- | --- | --- |
| Policy | `policyHash` | Canonical JSON and digest |
| Session | `keyHash` | Public key, deployment, times and one verified registration proof |
| Publication | Chain, registry, key hash | Pending transaction, confirmation or failure |
| Observation | `observationId` | Policy hash, key hash, signed times, object reference, digest and archive sequence |
| Purchase | Buyer and logical request ID | Terms, optional retry key, payment identity, status and result or page |
| Job | Internal job ID | Work key, waiters, lease, attempt generation, replica, boot and session generations, key hash and staged object references |

```text
observationId = H("observation", feedId, keyHash, startedAtMs:u64, observedAtMs:u64, K(payload))
```

- Keep verified session records and proofs indefinitely. Reject conflicting records for the same hash.
  Keep the release manifest and effective trust history with the archive.
- Store one permanent policy per hash. Provision tracked policies separately.
  Use the [archive commit](#archive-commit) for new policies and observations.
- Store one verified observation per ID. A cache hit adds no observation.
  An equal price at a different time creates a different ID. Compare stored bytes on conflicts.
  Use an increasing archive sequence for stable [history pages](api.md#history).
- Keep R2 private. Serve public tracked values through an explicit two-field projection.
  Never forward a stored result object or a reusable signed URL to a public chart.

<details>
<summary>Example archive index and page query for one deployment</summary>

The tables below contain committed records only. Keep staging references on jobs and pending purchases.
Store hashes as raw bytes. The session object holds the key and proof. The observation object holds the result.
Keep the sequence fixed for the duration of a history query. Set both cursor fields to null on the first page.

```sql
CREATE TABLE policies (
  policy_hash BLOB PRIMARY KEY NOT NULL CHECK (length(policy_hash) = 32),
  policy_object TEXT NOT NULL
);
CREATE TABLE sessions (
  key_hash BLOB PRIMARY KEY NOT NULL CHECK (length(key_hash) = 32),
  issued_ms INTEGER NOT NULL CHECK (issued_ms > 0),
  expires_ms INTEGER NOT NULL CHECK (expires_ms > issued_ms),
  session_object TEXT NOT NULL
);
CREATE TABLE observations (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id BLOB NOT NULL UNIQUE CHECK (length(id) = 32),
  policy_hash BLOB NOT NULL REFERENCES policies(policy_hash),
  key_hash BLOB NOT NULL REFERENCES sessions(key_hash),
  started_ms INTEGER NOT NULL CHECK (started_ms > 0),
  observed_ms INTEGER NOT NULL CHECK (observed_ms >= started_ms),
  result_object TEXT NOT NULL
);
CREATE INDEX history ON observations(policy_hash, observed_ms DESC, id DESC);

SELECT id, observed_ms, result_object FROM observations
WHERE policy_hash = :policy AND seq <= :snapshot
  AND observed_ms >= :from_ms AND observed_ms < :to_ms
  AND (:cursor_ms IS NULL OR (observed_ms, id) < (:cursor_ms, :cursor_id))
ORDER BY observed_ms DESC, id DESC
LIMIT :page_size;
```

Use a separate purchase ledger. A query for public values must also check the tracking list and project the allowed fields.

</details>

## Fleet scheduling

A [Durable Object](https://developers.cloudflare.com/durable-objects/what-are-durable-objects/) coordinates each pool.
Persist inventory, slots and activity. Rebuild outstanding work from D1. Reconcile with provider state after restart.

- Wake a compatible host on authorized demand or an explicit schedule. Cap the queue, wake rate and concurrent proofs.
  Coalesce wake requests. Mark a host ready only after checking its health and loaded artifacts.
- Serialize boot proving per deployment, replica and session generation. Retries reuse the verified record.
  A new policy alone never wakes a prover. Authenticate every command and response.
- [Renew](#session-renewal) early enough for proving, delivery, optional chain confirmation and a retry.
  Stop dispatch to a lost replica immediately. A restart requires a fresh key.
- For each configured target, submit the same proof to its matching registry. Reconcile confirmations and reorganizations.
  An empty target list disables automatic publication. A failed transaction never triggers a new proof.
- For a tracked policy with a schedule, enqueue once per interval. Coalesce missed ticks.
  If the collector returns `503`, release the claim for that interval so the next tick can retry it.
  Use the same validation, signing and archive path as a paid request. A scheduled run has no buyer charge.
  An unscheduled policy runs only on demand.
- Keep the hosted collector running between requests. Release idle prover instances after the last lease.
  Alert on failed starts, unverified results, expiring trust inputs, publication failures and uncertain payments.

### Session renewal

The scheduler starts the prover before requesting a replacement key. This keeps startup outside the new key's lifetime.
The gateway selects one key for new collections. Each enclave has [two key slots](protocol.md#key-retirement).

| Stage | Key for new collections | Other key |
| --- | --- | --- |
| First boot | None until the gateway verifies and stores the proof | Pending first key |
| Normal service | Current key | None |
| Renewal | Current key while it has enough time left | Pending replacement |
| After the switch | Replacement key | Previous key finishes admitted work, then the enclave erases it |

```text
renew(replica, current):
    lease = claimNextSession(manifestDigest, replica, bootGeneration, current)
    candidate = verifiedRecord(lease.sessionGeneration)
    if candidate is absent:
        try:
            runner = acquireReadyProver(lease, manifestDigest)
            key, evidence, ttl = getOrCreateBootEvidence(lease.sessionGeneration)
            candidate = runner.prove(evidence, key, ttl, release)
            require verifySession(candidate, manifest, key, evidence.timestamp, ttl)
            commitVerifiedSessionOnceIfCurrent(lease, candidate)
        finally:
            clearWitnessAndReleaseProver(lease)
    require liveAndTrusted(candidate) and replica.owns(candidate.keyHash)
    enqueueMissingPublications(candidate, autoRegister)
    scheduleHandoverIfCurrent(lease, replica, current, candidate)
```

- Include startup, key loading, proving, verification, publication and a retry in the renewal budget.
  Begin while the old key has at least that much time left. Recalculate the budget from measured tail latency.
- Bind each session generation to the release, replica and boot. Combine concurrent renewal requests for the same generation.
  Call `enclave.boot` once per generation. If the previous key still occupies the second slot, defer the next renewal.
  Never create a third key.
- A retry takes a new lease on the same generation. Keep the signing secret inside the enclave.
  The collector keeps the boot evidence in memory for retries. The prover erases its own copy after each attempt.
  Discard the collector's copy after registration or when the generation ends.
  Retire an abandoned candidate without changing the active key.
  Only the current lease can commit or activate a session.
- Verify the candidate's deployment, key hash, issuance, expiry, proof and current trust before activation.
  Reject callbacks from an old lease or boot. Reconcile stored sessions and missing publications after a crash.
- On renewal, keep serving with the old key during publication while it has enough lifetime for delivery.
  Switch when the configured chains confirm or the old key reaches its last safe dispatch time, whichever comes first.
  With no current key or no publication targets, activate the verified replacement immediately.
- At the switch, change the active key and queue `retire(previous.keyHash)` in one scheduler operation.
  Bind retirement to the previous key's boot and session generation. Reject stale commands.
  Retry retirement until the enclave acknowledges it or the boot ends.
- The enclave closes admission to the previous key before it accepts the first collection for the replacement.
  Acknowledge retirement as soon as admission closes. Do not wait for earlier work to finish.
- Only collections already admitted by the enclave can finish under the retiring key, and only while it remains valid.
  If a late job misses admission, retry under a new attempt within the original deadline.
  Never extend a lifetime or rewrite a receipt during a retry.
- The [SDK can verify the saved proof locally](protocol.md#sdk-session-verification) before a chain confirms registration.
  An on-chain consumer must wait for confirmation on its own chain.
  Track confirmation per chain. A missing entry never blocks unrelated chains.

### Capacity loss

[Spot](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/using-spot-instances.html) uses spare EC2 capacity.
Request a Spot prover first at renewal. If Spot cannot start in time or AWS interrupts the prover,
the scheduler automatically requests **one temporary On-Demand prover per renewal**.
The collector keeps its current market and can sign while its key remains valid.
To use Spot only, set [`prover.onDemandFallback`](implementation.md#operator-configuration) to `false`.

For example, suppose the key expires at noon. Request Spot at 11:45.
If Spot is still unavailable at the last safe start time of 11:55, switch to On-Demand.
Terminate the prover after saving the verified proof, on failure or at the attempt deadline.
After the fleet accepts the termination request, the scheduler can activate a verified session.
It keeps the job ID across restarts and checks termination until EC2 releases the instance.
Wait for EC2 to confirm termination before starting another prover, including a fallback.
See the [cost example](research/hosting.md#cost-model).
These example times assume five minutes cover the remaining work. Measure that interval before deployment.

1. Reserve time for the fallback, publication and a safety margin. Cancel pending Spot requests and retire the previous lease first.
   Record the fallback attempt against the renewal before launch. Reuse its request ID after a scheduler restart.
   Terminate any late Spot launch. With Spot only, retry within the configured budget.
   Alert if neither market can supply a prover. [On-Demand can also run out](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/troubleshooting-launch.html).
2. If a prover fails, reuse the same boot evidence while the collector still owns the valid key.
   Check for an existing verified session before retrying. Never race two paid attempts for the same key.
3. If the collector fails, invalidate its pending work. A replacement must boot with a fresh key.
   Keep previously verified records for lookup and history.
4. If no valid session can serve a fresh request, wait within the caller's deadline or return `503` for unavailable capacity.
   Return `504` at the deadline. Release unused quota. Never charge for a failed delivery.
