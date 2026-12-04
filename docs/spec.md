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

TLS authenticates the server to its client. Both peers have the keys that protect the response, so a third party needs evidence of what the client did. NanoFetch puts the TLS client, extraction code, and signer inside an AWS Nitro trusted execution environment (TEE). A zero-knowledge (ZK) registration proof ties the signing key to the approved program. For each update, the consumer can check a ZK proof of the signature or check the signature directly. [TLS record protection](https://www.rfc-editor.org/rfc/rfc9846.html#section-5.2)

| Dependency | What the consumer relies on |
| --- | --- |
| Upstream API | The consumer trusts the endpoint to report accurate data and give each field its documented meaning. Binance can report an incorrect price over an authentic connection. |
| HTTPS certificate authorities (CAs) | The roots accepted for the feed identify which authorities may certify the endpoint. The enclave checks the certificate chain, its validity period, and the requested hostname. |
| AWS Nitro | Nitro isolates the signing and TLS keys. Its attestation identifies the enclave image and binds data supplied by that image. The consumer pins the AWS attestation root separately from the HTTPS CA bundle. |
| Published code and verifiers | Reviewers check which code can sign. A reproducible build links the source to the accepted image measurements. The consumer relies on the proof system, its setup, and the verifier code. It pins its own accepted configuration and verification keys. |

The host and gateway can delay a request, withhold a result, or choose which valid observation to serve. Any operator can run the approved image in its own AWS account and register its own key. The consumer applies the same checks to every operator.

## Feed definition and public payload

A feed author publishes a versioned definition. The enclave computes `policyHash` from the definition it uses and executes its bounded declarative extraction rules directly inside the approved image.

| Part of the definition | What it fixes |
| --- | --- |
| Request | HTTPS host and port, method, path template, permitted parameters and their encoding, and allowed headers and body fields. |
| Response | Accepted HTTP status and framing, maximum body size, field types, and the rule for selecting a record. |
| Output | Field mapping, order, types, units, fixed-point scale, and checks for missing or out-of-range values. Funding rates have a sign and an explicit funding interval. |
| Time | Which source field gives the event time, whether the feed claims only a fetch time, and the maximum age and request duration. |

The first release ships working price and funding feeds for Binance, Lighter, and Hyperliquid. It covers Binance spot and futures prices, plus perpetual market prices and signed funding rates for all three venues. Feed IDs distinguish last trade, mark, and index prices where the venue publishes them. Each funding payload identifies the instrument, rate scale, and funding interval. [Lighter market data API](https://github.com/elliottech/lighter-python/blob/main/README.md) and [Hyperliquid perpetuals API](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint/perpetuals)

The release includes a single bounded declarative extractor powering both the launch venue feed definitions and other public JSON APIs. A definition can select fields by path, select a record by a validated parameter (including indexed lookup across parallel arrays), convert decimals to fixed-point integers with checked arithmetic, and map fields into an ordered packed binary schema. The enclave enforces limits on response bytes, records, and extraction work. Missing fields, ambiguous record selection, and values outside the schema cause the fetch to fail. An author can publish a feed that uses these operations by changing only its definition.

For example, a Binance feed can request `GET https://api.binance.com/api/v3/trades?symbol=BTCUSDT&limit=1`. The rule requires exactly one trade. These example values use the requested symbol and Binance's sample response. [Binance recent trades](https://developers.binance.com/en/docs/catalog/core-trading-spot-trading/api/rest-api/market#get-trades)

| Payload field | Input | Published value |
| --- | --- | --- |
| Trading pair | Validated `symbol` parameter | `BTCUSDT` |
| Price in USDT per BTC | First trade's `price` string, `"4.00000100"` | `value = 400000100`, `scale = 8` |
| Source time | First trade's `time` field | `sourceTimestampMs = 1499865549590` |

The enclave computes `requestHash` from the canonical method, URL, headers, body, and validated extraction selector parameters it uses. The signed payload includes the format version, feed ID, `policyHash`, `requestHash`, HTTPS bundle hash (`caBundleHash`), typed result, and observation time (`observedAtMs`). It includes the source time when the policy defines one. The consumer reconstructs the expected request and selector identity from the public definition and parameters. Changing `BTCUSDT` to `ETHUSDT`—or selecting a different instrument from a multi-instrument response—changes the expected request hash.

## From request to verified observation

### Low-level infrastructure map

The EC2 parent carries TLS records between the enclave and the upstream API. The enclave owns the TLS session. The parent runs the update prover and can send registration work to a separate AWS worker.

```mermaid
flowchart TD
    subgraph service["Proof service on AWS or Cloudflare"]
        api["Gateway and<br/>payment adapter"]
        storage["Hot cache and<br/>proof archive"]
        fleet["Fleet controller"]
        api <-->|"Read or save"| storage
        api -->|"Wake on miss"| fleet
    end
    subgraph ec2["Nitro-capable EC2 instance"]
        parent["Untrusted parent<br/>Job API and prover<br/>TLS relay"]
        enclave["Nitro enclave<br/>TLS, extraction, signing"]
        parent <-->|"Virtual socket"| enclave
    end
    api <-->|"Job and result"| parent
    fleet -->|"Start or stop"| ec2
    api -->|"Via caller"| verify["SDK or on-chain<br/>verifier"]
    parent <-->|"TLS records"| upstream["Upstream<br/>HTTPS API"]
    enclave <-->|"Attestation"| nsm["Nitro Security<br/>Module"]
    parent <-->|"Registration"| worker["AWS registration<br/>worker (optional)"]
```

### 1. Register the enclave key

The enclave generates a temporary secp256k1 signing key in protected memory. It hashes the HTTPS CA bundle it loads and fixes that bundle for the key's lifetime. It asks Nitro to attest the public key and configuration. Nitro signs a document that includes the image measurements and a timestamp. [AWS Nitro attestation document](https://docs.aws.amazon.com/enclaves/latest/user/verify-root.html)

An untrusted prover builds the registration proof. The circuit verifies Nitro's signature and the certificate chain to the pinned AWS root. It matches the public key, production image measurements, registration tag, and runtime configuration to the fields Nitro signed. The key lease starts at the signed attestation time and uses a fixed or Nitro-attested duration capped at one hour in the first-release profile. A consumer can require a shorter lease.

The registration exposes the public key, the configuration hash (`signerConfigHash`), `caBundleHash`, and the lease interval. The configuration hash composes an immutable enclave code hash (approved image measurements, Nitro root, and proof/key scheme identifiers) with `caBundleHash`, allowing consumers to rotate dated CA bundles without changing enclave or feed parameters. Anyone can submit the proof to a key registry. An off-chain client can check the same evidence locally. A warm operator can register the next key before the current lease expires.

### 2. Fetch, extract, and sign

1. The enclave validates the parameters and builds the request from the feed definition. The Nitro parent relays network traffic over a virtual socket. The enclave owns the TLS session and keeps its session keys in protected memory. [AWS enclave networking](https://docs.aws.amazon.com/enclaves/latest/user/enclave-networking.html)
2. The enclave completes a full TLS handshake for each fetch. It checks the server's certificate chain against the loaded CA bundle, matches the hostname, and checks certificate validity at handshake time. It sends the request and decrypts the response inside the enclave. [TLS service identity](https://www.rfc-editor.org/rfc/rfc9525.html#section-6) and [certificate path validation](https://www.rfc-editor.org/rfc/rfc5280.html#section-6)
3. The enclave validates the response, extracts the typed result, and records `observedAtMs`. It checks the time limits before signing. Only this fetch path can sign an observation. It takes the result from the authenticated TLS session.
4. The enclave returns a signature over the protocol tag, `signerConfigHash`, and canonical payload digest. In direct signature mode, the caller receives that signature. In ZK mode, the prover uses the signature and public data to build an update proof. Its public inputs identify the key, configuration, and payload digest. The enclave keeps the raw response and private keys in protected memory.

### 3. Verify the result

The consumer selects the accepted configuration and update mode. A request defaults to a ZK update. The consumer must explicitly accept direct signatures. Both modes require a valid registration proof or a matching record in the consumer's key registry. The consumer hashes the supplied payload and checks the feed, request, and CA hashes against its expected values.

- **ZK update.** Verify the proof against the registered key, configuration, and payload digest. A consumer that requires a ZK update rejects a signature-only response.
- **Direct signature.** Verify the canonical secp256k1 signature over the same message with the registered key.

After verifying either form of evidence, apply the same lease, freshness, ordering, and challenge rules.

EVM, Solana, and the off-chain SDK support both modes. The first-release portable ZK profile (`proofSystemId = 1`, `keySchemeId = 1`) uses Groth16 over BN254 with a separate circuit and verification key for registration and for updates, reserving versioned scheme IDs inside the enclave configuration hash for future transparent, post-quantum hash-based proofs (such as WHIR) and post-quantum signing keys as target chains adopt them. Publish the setup records, proof encoding, public input order, and verification keys. Each target must accept the same saved proof bytes and public inputs. A chain adapter can wrap them in its own transaction format. [EVM pairing support](https://eips.ethereum.org/EIPS/eip-197) and [Solana cryptographic syscalls](https://solana.com/developers/docs/core/programs/syscall-reference)

## Checks every implementation must enforce

| Rule | Required behavior |
| --- | --- |
| Image and key | Registration checks the published Nitro measurements for the image, kernel, and application (PCR0, PCR1, and PCR2). It rejects debug measurements, an untrusted root, or an excessive lease. Repeating a registration preserves the original expiry. [AWS image measurements](https://docs.aws.amazon.com/enclaves/latest/user/set-up-attestation.html) |
| HTTPS roots | The enclave uses only the bundle it hashed. The bundle hash in the payload must match both the registration input and a hash the consumer accepts. The server can renew its certificate under an accepted root. |
| HTTP response | For HTTP/1.1, accept an uncompressed HTTP 200 response with a matching `Content-Length` or complete chunked framing. Apply the feed's byte limit to both. Cap chunk count and framing bytes. Reject responses with both `Content-Length` and `Transfer-Encoding`. Reject conflicting lengths, incomplete bodies, redirects, and data beyond the limit before extraction. |
| JSON response | Reject duplicate keys, missing required fields, invalid types, and arithmetic overflow. Each feed specifies which fields it permits. Apply the same extraction rule to the decoded body for both HTTP framing modes. |
| Encoding | The protocol version fixes byte order, field lengths, signed quantities, units, and hash functions. Tag each structured hash by its purpose. Encode each 256-bit digest in the circuit as two range-checked 128-bit limbs. The release supplies exact bytes and expected hashes for each test vector. |

### CA publication and rotation

NanoFetch publishes the default HTTPS CA bundle and a version record with the SHA-256 hash of the exact file. Independent operators can mirror it or publish their own version. The consumer controls which bundle hashes its local verifier or on-chain policy accepts. Each accepted entry has an activation time and a retirement time. An emergency revocation records the earliest observation time the consumer distrusts.

The enclave can load the packaged default or an external bundle. It hashes the bytes it actually uses. Rotation starts a new signing key and registration with the new public `caBundleHash`. Replacing an external bundle can reuse the enclave image and circuits. Replacing an embedded bundle also requires approval of the new image measurements.

During a planned overlap, consumers can accept both versions. Live use requires acceptance of the bundle at observation and use time. A historical check uses the observation time and honors any revocation cutoff, including one published later.

### Time, ordering, and reuse

The enclave uses fresh Nitro attestation timestamps before the TLS handshake and after reading the body. It binds each request to a fresh random nonce, checks that time advances or stays equal, and enforces the feed's request duration limit. It uses the first timestamp for certificate validation and the second for `observedAtMs`. [AWS attestation fields](https://docs.aws.amazon.com/enclaves/latest/user/verify-root.html)

- **Lease at observation.** Every mode requires `startMs <= observedAtMs < endMs`. An app uses its trusted clock for `nowMs`. A contract uses chain time.
- **Live lease policy.** The default also requires `startMs <= nowMs < endMs`. A consumer can select a policy that accepts delivery after expiry if the observation was inside the lease and still passes every age and CA check. The consumer pins this choice.
- **Clock skew.** The default future-time tolerance is zero. A feed and consumer can each set a finite upper bound in milliseconds. At use, apply the smaller bound. Reject a timestamp further ahead of the checking clock than that bound. Treat an allowed future timestamp as age zero. Skew never extends the key lease.
- **Data age.** An event-time feed requires a source timestamp. The enclave checks it against `observedAtMs` under the feed's age and skew limits. At use, the consumer checks both times against `nowMs` and applies the tighter age and skew limits. A fetch-time feed checks only `observedAtMs`. Its claim concerns when the enclave read the value.
- **Reuse.** A consumer that stores only the latest value requires a newer source time, or a newer observation time for a fetch-time feed. A caller that needs a new fetch can supply a one-time challenge. The enclave includes the challenge in the signed observation, and the caller checks and consumes it.
- **Historical observation.** Check `startMs <= observedAtMs < endMs` against the registration evidence. Apply the source-time rule and the configuration the consumer accepts for that observation, including any revocation cutoff. An archived proof keeps its original observation time after the key expires.

Each release publishes the enclave and circuit source, build instructions, image measurements, CA bundle, feed definitions, and verification keys. Conformance tests must accept proofs from two independent operators and reject a substituted parameter or bundle. Test vectors also cover negative funding rates and lease boundaries. Two valid observations can have different prices if the endpoint changes between requests.

## Proof service and deployment

Both first-release deployment templates include a gateway for apps and agents. It exposes the catalog of supported feed policies and active configurations, and serves fresh observations and archived proofs. Callers can also reach an independent prover directly.

### Cache and archive

Share a proof job only when the policy, request (including selector parameters), signer configuration, update mode, and any challenge match. Apply the caller's live or historical verification rules before delivery. As proofs are generated, the archive passively records each observation under an immutable record ID indexed by policy, request, and observation time, storing the payload, signature, completed ZK update proof, registration evidence, and version identifiers so historical reads work while the prover fleet is offline. A lookup with no recorded observation returns a miss.

### Per-request payments

The gateway supports free access, API keys with quotas, and paid delivery. The operator configures the price, payment network, and recipient. The release includes an x402 adapter and a common interface for other machine-payment libraries. The adapter quotes the price and verifies authorization. When a fresh or cached result passes verification, the gateway settles payment once and returns the result and receipt. If delivery fails, the same purchase ID retrieves both without a second charge. Pending and failed jobs incur no proof fee. [x402 authorization and settlement](https://github.com/x402-foundation/x402/blob/main/specs/x402-specification-v2.md)

### On-demand compute

If a fresh proof needs a host, the controller starts a Nitro-capable EC2 instance and its enclave. A cold start requires a new key and registration. A short-lived worker can build the registration proof from public attestation data. While it waits, the gateway can return a pending response with a retry time and serve archived proofs.

The operator sets an idle timeout and a maximum fleet size. A minimum of zero lets the controller stop all idle hosts after active jobs finish. A higher minimum keeps capacity ready for live requests. Stopping the EC2 parent saves on-demand compute charges. Storage can still incur charges. [EC2 billing by instance state](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-instance-lifecycle.html)

### Deployment templates

The release ships an AWS-only template and an AWS with Cloudflare template. Both run the enclave on Nitro-capable EC2. Each supports paid requests, durable history, on-demand startup, and a configurable pool of warm hosts.

| Function | AWS only | AWS with Cloudflare |
| --- | --- | --- |
| Gateway and payment adapters | API Gateway and Lambda | Workers |
| Job coordination and purchase records | DynamoDB conditional writes | Durable Objects |
| Hot cache and historical storage | DynamoDB cache and index, S3 proof objects | KV hot cache, R2 proof objects, D1 historical index |
| Fleet control | AWS controller with a role scoped to the prover fleet | Cloudflare gateway calls the same AWS controller |
| Proof generation | EC2 parent, Nitro enclave, and a separate registration worker when configured | Same AWS resources |

## First-release acceptance criteria

| Area | Required result |
| --- | --- |
| Feed support | Publish a working definition, schema, and reference payload for each supported venue feed. Add a public JSON feed by definition alone. For the same sample response, the generic extractor must return the expected bytes with fixed-length and chunked framing. Reject a truncated or oversized response, and prove distinct selector parameters produce distinct request hashes. |
| Update proofs | Register keys from two independent operators. Run the same saved registration proof, ZK update proof, and direct signature on EVM, Solana, and the off-chain SDK. Check both on-chain paths within the target networks' transaction limits. Reject a changed parameter and a signature submitted to a ZK-only consumer. |
| Root updates | Rotate the external bundle while keeping the circuit verification keys. An opted-in consumer accepts the new hash. A consumer that pins the old hash rejects the new one. Test an embedded bundle update and enforce the historical revocation cutoff. |
| Time and leases | Test both live policies with an observation made just before expiry and delivered just after it. Reject an observation made at expiry in both modes. Test the age and skew boundaries, a missing event time, and an archived proof after key expiry. Measure the two Nitro time reads per fetch. |
| Deployment | Run each template from zero hosts and with a warm host. Concurrent matching requests must share a proof job. Retry a paid delivery and verify a single settlement. Read archived proofs after the fleet stops. Publish the instance sizes, cold boot time, registration time, warm request latency, and measured cost for the stated workload and region. |

## Planned codebase

The codebase is organized into four packages plus a root SST v3 deployment configuration (`sst.config.ts`). The enclave, EC2 parent prover, shared protocol codec, and `gnark` Groth16 circuits live in a single pure-Go module under `packages/tee/`. Feed definitions, pinned `curl.se` CA root bundles, and canonical test vectors live under `packages/policies/`. The project cites `MiniTLSOracle` as the conceptual prototype for the enclave and prover. See [implementation-plan.md](./implementation-plan.md) for the detailed build order and invariants.

```text
nanofetch/
├── sst.config.ts          Unified SST v3 deployment (AWS-only or AWS + Cloudflare + EC2 Nitro fleet)
├── docs/
│   ├── spec.md            Product and technical specification
│   └── implementation-plan.md
├── packages/
│   ├── policies/          Feed definitions, pinned curl.se CA bundles, schemas, and golden test vectors
│   ├── tee/               Go module: protocol/, circuits/ (gnark Groth16), enclave/, prover/, and .eif build/
│   ├── contracts/
│   │   ├── evm/           Foundry EVM key registry and payload verifier
│   │   └── svm/           Pinocchio Solana Rust key registry and payload verifier
│   └── service/           Shared Hono gateway (x402/API-key/cache/archive), fleet controller, and TS SDK
└── README.md
```
