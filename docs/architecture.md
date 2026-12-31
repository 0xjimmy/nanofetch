# Architecture

[Review guide](README.md) · [Protocol](protocol.md) · [Implementation](implementation.md)

A **deployment** pins one collector image, trust policy, circuit and verifier set.
A **session** starts at the signed Nitro timestamp for a fresh set of enclave keys.
A **policy** describes one HTTPS request, extraction program, output schema and duration limit.
An **observation** records one successful execution. A **receipt** authenticates its payload and times.

## One session, many policies

```mermaid
flowchart LR
    E[Measured enclave] -->|Boot evidence via parent| P[Temporary prover]
    P -->|Registration proof| G[Gateway]
    G -->|Verify and store once| S[Public session record]
    S -->|Same proof| V[SDK or chain registry]
    G -->|Policy and key hash via proxy and parent| E
    E <-->|TLS via parent relay| O[HTTPS origin]
    E -->|Signed observation via parent and proxy| G
    G -->|Payload and receipt| C[Consumer]
    V -->|Verified session| C
```

1. The enclave generates a volatile BLS and ML-DSA key set. Nitro signs the key commitment and issuance time.
2. An external prover proves the [registration statement](protocol.md#registration-proof) once.
   The gateway verifies and stores the public session record. Anyone can register it on a supported chain.
3. A buyer supplies a policy or its hash and an [observation cutoff](api.md#request-an-observation) in Unix milliseconds.
   The gateway can reuse a valid result when its signed `observedAtMs` exceeds the buyer's `observedAfterMs`.
4. On a miss, the enclave checks the policy, opens TLS, reads the response and encodes the outputs.
   It reads the final Nitro timestamp and checks the [policy guards](policy.md#source-freshness).
   Only then does it sign the policy binding, session ID, payload digest and two times.
5. The gateway verifies the result and stages it privately. The first successful purchase or a scheduled run
   [archives it once](gateway.md#archive-commit). Each buyer pays separately.
6. The [SDK](protocol.md#sdk-session-verification) verifies registration locally by default. It can also use a trusted registry.
   Every consumer checks the public key hash and each signature against its expected policy and trust settings.

A second policy can change the URL, schema and calculation without a new key or proof.
A new boot, replica or renewal creates a separate session. A new image, circuit or setup uses a separate deployment.
A new chain uses the existing proof with its matching verifier.

## Hosted deployment

Keep a small EC2 parent and its Nitro enclave running between requests. They form one collector.
Keep the session key in enclave RAM. Never seal or restore it. The default session lasts 24 hours.

The gateway schedules a separate EC2 prover before the collector needs a new key.
The prover can see the private attestation. It receives no signing secret, HTTPS response or buyer data.
The gateway verifies the proof against the pinned deployment before it accepts a session.
Release the prover after saving the proof. Publication and delivery continue without it.

Each enclave holds **at most two session key sets**. Only one accepts new collections.
During [renewal](gateway.md#session-renewal), the current key serves requests while the prover certifies the replacement.
After the switch, the enclave automatically erases the old key when its last collection ends or the key expires, whichever comes first.
A restart destroys all keys. The new collector must complete boot registration before signing results.

### Collector network

Reuse the [regional API Gateway and VPC Lambda proxy](../sst.config.ts) for health checks, session control and collection.

```mermaid
flowchart LR
    W[Cloudflare Worker] <-->|HTTPS| A[AWS API Gateway]
    A <--> L[NitroProverProxy Lambda]
    L <-->|Private IP| P[EC2 parent]
    P <-->|vsock| E[Nitro enclave]
```

- **Dispatch.** The Worker's HTTPS connection ends at API Gateway. The [proxy](gateway.md#collector-dispatch)
  checks the service credential and contacts the parent at its private address.
  The parent sends session commands and collection jobs to the enclave over a virtual socket (`vsock`).
  Signed results follow the same path back to the Worker.
- **Inbound traffic.** Open no public ports on the parent over IPv4 or IPv6.
  Allow only the Lambda security group to reach the parent API port. Omit the beta's direct debugging rule.
- **Origin requests.** Keep public IPv4 on the parent for outbound connections through the internet gateway.
  Use IPv6 where available. Omit the NAT gateway from the hosted stack.
  The parent relays TCP bytes. The enclave authenticates the origin and terminates [TLS](policy.md#https-request).

## Price example

The [policy](examples/policy.json) requests `/price?asset=BTC`. Its program reads one record.
It multiplies the exact decimal price by `10**8` and checks the cast to `uint128`.
The [observation](examples/observation.json) contains two ABI words for price and trade time.
The trade is 400 ms old at collection. This policy accepts up to 30 seconds. Consumers can check the trade time again at use.

- Collection starts at `1800000000100` and ends at `1800000000400`. The result passes a cutoff of `1800000000250`.
- A buyer who specifies `1800000000400` needs a later observation. A cache hit preserves the original times and signature.
- A second observation of the same price has its own times and receipt.
- A chart can show the latest price immediately for a tracked policy. The public chart response excludes proof material.

## Ownership

| Component | Responsibilities |
| --- | --- |
| Rust enclave | Key custody, Nitro readings, TLS, bounded evaluation, ABI and signing |
| Rust EC2 parent | Encrypted transport relay, process health and dispatch to the prover |
| API Gateway and VPC Lambda | Authenticate service requests and relay health checks, session commands and collections to the private parent address |
| Go circuit package | Check Nitro evidence, prove registration with gnark and export verifier artifacts |
| Cloudflare Worker | Public API, payment, policy lookup, scheduling, verification and archive |
| Preact + Hono app and SDK | Pages, selective islands, policy authoring, local names, verification, key lookup and transaction encoding |
| Consumer or registry | Pin trust, verify registration, check freshness and prevent replay |
| Operator CLI | Apply declarative configuration and manage access, publication and fleet operations |

## Trust and failure

- The proof authenticates boot evidence. The measured program enforces HTTPS, time checks and extraction.
  The origin can still report an incorrect value. No response proof reruns the program.
- A stolen session key affects **every policy** in that session.
  Stop dispatch, publish the affected trust cutoff and rotate. A restart cannot invalidate a copied secret.
- The session starts at attestation issuance. The default lifetime is 24 hours.
  Read the [certificate time rule](protocol.md#nitro-validation) before accepting this risk.
- The parent can delay or drop traffic. It cannot choose a trusted key or supply plaintext for signing.
  The gateway can omit results. History proves the returned records, without a completeness guarantee.
- Policies and outputs must be safe to disclose. Payment controls access to signed results at the gateway.
  A buyer can redistribute a receipt. A public session proof alone authenticates no price.
- A different TEE needs its own evidence and time checks, image and verifier deployment.
  Keep the shared policy and observation interfaces where their guarantees hold.
