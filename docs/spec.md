# NanoFetch oracle specification

## What NanoFetch provides

NanoFetch is an open-source oracle for public HTTPS APIs. A feed defines the request, the fields to extract, and the output format. A contract or an application receives the structured result, called a payload, and a proof it can check independently.

For example, a settlement contract can require a BTC trade price from Binance. It can check the venue, trading pair, price units, and age before it uses the price. An app or agent can buy that observation on demand. If the service is unavailable, another operator can run the same feed and produce a proof that the contract accepts.

### High-level infrastructure map

An app can use the hosted gateway or contact an operator directly. The app can check the result locally or submit it to a contract.

```mermaid
flowchart TD
    caller["App, agent,<br/>or relayer"]
    gateway["Hosted proof<br/>gateway"]
    operator["Operator's<br/>Nitro prover"]
    source["Upstream<br/>HTTPS API"]
    verifier["EVM, Solana, or<br/>off-chain verifier"]
    caller <-->|"Hosted request and result"| gateway
    gateway <-->|"Fresh proof job"| operator
    caller <-->|"Direct request and result"| operator
    operator <-->|"Authenticated HTTPS"| source
    caller -->|"Payload and evidence"| verifier
```

## What the consumer trusts

> An enclave running the approved program authenticated the configured HTTPS endpoint, sent the specified request, and derived this payload from the response.

Nitro authenticates the image measurements and signs data supplied by the measured code. The consumer must approve the measurements for the release that owns TLS and applies the policy. An AWS signature alone can also authenticate a different enclave program. [AWS Nitro trust model](https://docs.aws.amazon.com/enclaves/latest/user/verify-root.html)

| Dependency | Trust assumption |
| --- | --- |
| Upstream | The endpoint reports the fact accurately. An exchange can serve an incorrect price over an authentic TLS connection. |
| HTTPS roots | The selected authorities certify the origin correctly. The enclave checks the server name, chain and certificate time. |
| AWS Nitro | Hardware isolation protects the TLS session. The Nitro PKI authenticates the release measurements, time and digest. |
| Release and policy | The consumer obtains expected measurements, policy bytes and CA digest from sources it trusts. The consumer trusts its own verification code and clock. |

The host can delay, withhold or select a valid observation. Freshness, a caller challenge and application state control when the consumer can use it.

## Feed definition and public payload

The policy contains a fixed GET or POST request, an optional JSON body, extraction expressions, an ordered output schema and a time policy. The Go enclave and verifier both derive the feed ID, canonical policy hash and exact HTTP request hash. A changed selector always changes the policy hash. A CA update changes the hash of the PEM bytes and can keep the same policy and image. [Fixed policies](../packages/policies/README.md)

The 18 example policies cover BTC mark, index, oracle, last, bid and ask prices where each venue supplies them. For example, the Binance spot last-price policy requests one BTCUSDT trade. The input price `"4.00000100"` yields the integer `400000100` at scale 8. Its source time comes from the trade record. [Binance spot policy](../packages/policies/feeds/binance-spot-btcusdt-last.json)

## From request to verified observation

### Low-level infrastructure map

```mermaid
sequenceDiagram
    participant C as Caller
    participant P as EC2 parent
    participant E as Measured enclave
    participant N as Nitro Security Module
    participant S as HTTPS origin
    C->>P: Fixed policy or feed and caller challenge
    P->>E: Policy, CA bytes and challenge
    E->>N: Start-time request with fresh nonce
    N-->>E: Signed start time
    E->>S: Fresh TLS 1.3 through parent relay
    S-->>E: Authenticated HTTP response
    E->>E: Extract and encode typed result
    E->>N: Observation digest and fresh nonce
    N-->>E: Signed digest, measurements and end time
    E-->>P: Canonical payload and Nitro document
    P-->>C: Raw Nitro v2 evidence
```

### Fetch and attest

Only the measured fetch path can request an observation document. It validates the policy and hashes the exact CA bytes. It uses the first signed time to validate the server certificate. It sends the serialized request once. It requires a bounded, uncompressed HTTP 200 response and explicit HTTP/1.1 framing. It rejects duplicate JSON keys, missing fields, invalid types and output overflow. The final document binds `SHA256("nanofetch:observe:v2" || canonicalPayload)` after extraction. The signed NSM timestamp supplies `observedAtMs`.

### 3. Verify the result

The verifier checks the COSE ES384 signature and X.509 chain against its built-in AWS Root-G1. It requires nonzero PCR0, PCR1 and PCR2 that match trusted release measurements. It recomputes the payload digest and verifies the policy, request, CA digest, challenge and output encoding. All three raw evidence fields are mandatory. [Wire format and verification commands](../packages/tee/README.md)

For a ZK request, the EC2 parent returns the raw evidence, a native Spartan/WHIR proof, 14 public inputs, the key digest, the circuit profile ID and the decoded observation. The caller verifies the proof with its pinned key. It checks the public inputs and decoded observation against its own raw verification. The application can then encode the original payload, proof bytes and public inputs with the Ethereum ABI. [Circuit profile and ABI](../packages/circuits/README.md)

### CA publication and rotation

The consumer selects the allowed CA digest and trust interval for the entire request. Live use also requires current acceptance. Archive verification applies the consumer's current knowledge of any compromise at the signed observation time. File names and bundle dates are lookup aids.

### Time, ordering, and reuse

- The signed end time must be at or after the signed start time committed by the enclave. The duration must fit the policy.
- Live checks require a finite maximum age and cap future skew. Event-time policies also check the source timestamp against the observed time and the caller's clock. Fetch-time policies establish when the enclave read the response.
- A challenge is optional. A consumer that requires a fresh action supplies a nonzero, unpredictable 32-byte challenge and consumes it atomically. A latest-value store compares timestamps before applying an update.
- Historical verification authenticates an observation at its signed time under the supplied release and CA rules. It applies event age at observation and the retroactive CA cutoff.

## Proof service and deployment

The demo exposes `GET /health` and `POST /observe` on the Go parent. The parent and enclave run on one EC2 host. The planned gateway adds a policy catalog, fresh observations, and archived proofs. Callers can also reach an independent operator directly.

### Cache and archive

A future gateway can share work only when the image, policy, request, CA hash, evidence kind and challenge match. Save the payload and its Nitro document together with the release inputs. An archive consumer can verify them after the fleet shuts down. A lookup with no recorded observation returns a miss.

### Per-request payments

The gateway supports free access, API keys with quotas, and paid delivery. The operator configures the price, payment network, and recipient. The release includes an x402 adapter and a common interface for other machine-payment libraries. The adapter quotes the price and verifies authorization. When a fresh or cached result passes verification, the gateway settles payment once and returns the result and receipt. If delivery fails, the same purchase ID retrieves both without a second charge. Pending and failed jobs incur no proof fee. [x402 authorization and settlement](https://github.com/x402-foundation/x402/blob/main/specs/x402-specification-v2.md)

### On-demand compute

If a fresh proof needs a host, the controller starts a Nitro-capable EC2 instance and its enclave. The new host can serve a request as soon as its measured enclave is ready. The demo uses systemd to restore the enclave after exit.

The operator sets an idle timeout and a maximum fleet size. A minimum of zero lets the controller stop all idle hosts after active jobs finish. A higher minimum keeps capacity ready for live requests. Stopping the EC2 parent saves on-demand compute charges. Storage can still incur charges. [EC2 billing by instance state](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-instance-lifecycle.html)

### Deployment templates

The service design includes an AWS-only template and an AWS with Cloudflare template. Both run the enclave on Nitro-capable EC2. Each supports paid requests, durable history, on-demand startup, and a configurable pool of warm hosts.

| Function | AWS only | AWS with Cloudflare |
| --- | --- | --- |
| Gateway and payment adapters | API Gateway and Lambda | Workers |
| Job coordination and purchase records | DynamoDB conditional writes | Durable Objects |
| Hot cache and historical storage | DynamoDB cache and index, S3 proof objects | KV hot cache, R2 proof objects, D1 historical index |
| Fleet control | AWS controller with a role scoped to the prover fleet | Cloudflare gateway calls the same AWS controller |
| Proof generation | ProveKit on the Nitro parent EC2 instance. | Same AWS resources |

## First-release acceptance criteria

Use the fixed policy examples, exact request bytes and signed payload to test the Go implementation. Cover live HTTPS, a real Nitro restart, a separately built release pin, CA changes and archive verification. Each demo must remove its AWS stage. [Hardware acceptance plan](signed-observation-plan.md)

## Planned codebase

The policy package contains the feed definitions and the CA tool. The TEE package contains the Go policy validator, enclave, parent, verifier, and SST demo stack. The circuit package proves direct Nitro evidence and verifies the result off-chain. The product roadmap also includes an SDK, on-chain verifiers, and a hosted gateway. [Implementation plan](implementation-plan.md)
