# NanoFetch

**A trust-minimized oracle framework for public HTTPS APIs.**

NanoFetch combines trusted execution environments (TEEs) and zero-knowledge (ZK) proofs to turn public HTTPS responses into verifiable, structured observations. A contract or application can verify which endpoint supplied an observation, which request the enclave sent, and how it derived the result, without trusting a centralized operator. At a high level, consumers only need to trust the TEE environment running the approved code, the ZK setup and verifiers, an up-to-date HTTPS CA root bundle, and the responses of the target HTTPS endpoint.

Proofs are easy to generate on demand, either from servers anyone can spin up to accept payments or by spinning up your own as needed. Because verifiers enforce the same attestation and proof checks regardless of who ran the job, proofs are interchangeable across operators. This provides built-in redundancy and censorship resistance: if one server goes offline or refuses a request, callers can switch to another operator or self-host and produce a proof the same verifier accepts.

## Features

- **Attested HTTPS requests.** Published code in an AWS Nitro enclave authenticates the server, extracts the fields, and signs the payload. Consumers trust the upstream data, the selected certificate authorities, Nitro, the ZK setup, and the approved code and verifiers.
- **Independent verification.** Anyone can run the approved enclave image and register its key with a zero-knowledge (ZK) proof. EVM contracts, Solana programs, and off-chain clients can check a ZK update proof or verify the enclave signature directly.
- **Price, funding, and custom feeds.** Feed definitions cover Binance, Lighter, and Hyperliquid. A declarative format maps fields from other public JSON APIs into typed payloads.
- **Hosted or self-hosted proofs.** The gateway serves fresh observations and archived proofs. AWS-only and AWS with Cloudflare deployments support free access, API keys, and x402 payments per request.

## High-level infrastructure map

An app can use the gateway or contact an independent prover directly. It can verify the result locally or submit it to a contract.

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

[Low-level infrastructure map](docs/spec.md#low-level-infrastructure-map)

## How NanoFetch compares

Every oracle relies on upstream data sources (either a single endpoint or an aggregate across multiple sources). The matrix below compares trust roots, operator dependencies, collusion surfaces, and data scope at a glance—expand any protocol below for specifics.

| Oracle | Primary trust root | Self-host proofs | Liveness depends on | Party collusion risk | Data scope |
| --- | --- | --- | --- | --- | --- |
| **NanoFetch** | AWS Nitro TEE + CA roots | **Yes** | Any Nitro host or self | None *(TEE hardware)* | Any public HTTPS API *(1 source/proof)* |
| **Chainlink** | Vetted DON quorum + gov | **No** | Chainlink DON | DON quorum | Curated feeds *(multi-source)* |
| **Pyth** *(Core / Pro)* | Publishers + routers + DAO | **Relay only** | Pyth routers / streams | Publishers or routers | Curated feeds *(multi-source, 1 ms)* |
| **RedStone** | Whitelisted signers + AVS | **Relay only** | RedStone signers | Whitelisted signers | Curated feeds *(multi-source)* |
| **UMA** | Bonds + token voters | **Yes** *(bonded)* | Bonded watchers / DVM | >50% token voters | Any / subjective *(hours–days)* |
| **Primus zkTLS** | Attestor *(staked/TEE)* + CA roots | **Limited** | Attestor network | Prover + attestor | Public & private HTTPS *(1 source/proof)* |

<details>
<summary><strong>NanoFetch</strong> — TEE + ZK (AWS Nitro Enclaves)</summary>

- **What parties do:** Any operator's AWS Nitro enclave fetches a public HTTPS API, extracts typed fields per a feed policy, and signs the payload. A Groth16 ZK registration proof binds the ephemeral enclave key to Nitro attestation and the pinned CA bundle; updates verify via a ZK proof or direct signature.
- **Trust assumptions:** AWS Nitro TEE hardware/attestation, approved reproducible enclave and verifier code, at least one honest participant in the v1 Groth16 setup ceremony, consumer-pinned CA roots (and any optional consumer CA-rotation admin), and the target HTTPS endpoint. No integrity trust in the prover operator or gateway (a single host can only delay or withhold).
- **Trade-offs:** Permissionless proving (paid via x402/API keys or self-hosted) gives strong redundancy, censorship resistance, and support for any public HTTPS API via declarative policy. Relies on AWS Nitro hardware, proves one endpoint per observation by default (apps can combine multiple feeds), and targets public APIs rather than private user logins or 1 ms HFT.

</details>

<details>
<summary><strong>Chainlink</strong> — Data Feeds &amp; Data Streams</summary>

- **What parties do:** Permissioned Decentralized Oracle Network (DON) operators fetch from multiple aggregators/exchanges, reach off-chain OCR median consensus, and sign a report. Contracts verify a threshold of DON signatures (push for Data Feeds, pull for Data Streams).
- **Trust assumptions:** Honest BFT quorum of vetted DON operators, Chainlink governance/config, and upstream aggregators. Chainlink Staking v0.2 adds downtime-alert slashing on ETH/USD rather than cryptographic TLS provenance proofs.
- **Trade-offs:** Battle-tested multi-source aggregation, high uptime, and sub-second pull latency on Data Streams. Operators and feed listings are permissioned, so callers cannot self-host proving or permissionlessly add arbitrary public APIs.

</details>

<details>
<summary><strong>Pyth</strong> — Core &amp; Pro (formerly Lazer)</summary>

- **What parties do:** First-party publishers (exchanges, market makers) sign quotes. Independent routers aggregate prices and sign Merkle roots (3-of-5 quorum in upgraded Core/Pro; legacy Core used 13-of-19 Wormhole Guardians; early Lazer used DAO-pinned trusted signers). Anyone can relay signed updates on-chain.
- **Trust assumptions:** First-party publishers, the router/signer quorum (or designated Lazer signers), and Pyth DAO governance managing trusted signers and publishers.
- **Trade-offs:** Millisecond-level latency (Pro/Lazer) and first-party multi-publisher aggregation with confidence intervals. Signing, publishing, and feed listings are permissioned, Pro/Lazer streams are API-gated, and updates do not carry TLS provenance proofs.

</details>

<details>
<summary><strong>RedStone</strong> — Core / Classic &amp; EigenLayer AVS</summary>

- **What parties do:** Whitelisted data providers fetch from multiple sources and sign data packages. Consumer contracts verify at least `uniqueSignersThreshold` (typically 3–5) whitelisted signers and take the median on-chain; RedStone's EigenLayer AVS adds off-chain validation and restaked slashing deterrence.
- **Trust assumptions:** Honest threshold of whitelisted signers, whitelist governance, upstream sources, and EigenLayer AVS operators/slashing (where enabled).
- **Trade-offs:** Gas-efficient modular pull/push models, broad long-tail DeFi coverage, and multi-source aggregation. Still relies on a permissioned signer committee rather than cryptographic TLS provenance.

</details>

<details>
<summary><strong>UMA</strong> — Optimistic Oracle &amp; DVM</summary>

- **What parties do:** Anyone posts a bonded claim on-chain. If undisputed during the challenge window (e.g., ~2 hours), it finalizes optimistically; disputes escalate to UMA tokenholder voting (DVM, ~24–48h+) where the losing bond is slashed.
- **Trust assumptions:** Bond size exceeding profit from corruption, active honest disputers watching during the challenge window, and an honest >50% majority of UMA token voters.
- **Trade-offs:** Handles subjective or unstructured real-world events that deterministic APIs cannot answer, with no TEE dependency. Hours-to-days finality and capital bonds make it unsuitable for real-time feeds.

</details>

<details>
<summary><strong>Primus zkTLS</strong> — MPC-TLS &amp; Proxy-TLS</summary>

- **What parties do:** A client and an attestor either run MPC/interactive ZK over the TLS session (MPC-TLS) or route ciphertext through an attesting proxy (Proxy-TLS), then generate a ZK proof over the plaintext.
- **Trust assumptions:** Target HTTPS server, CA roots, and an attestor not colluding with the prover. Because self-hosting a plain attestor would allow trivial self-collusion, Primus mitigates this with staked attestors and/or TEE-hosted attestors.
- **Trade-offs:** Built for private, user-authenticated Web2 data (credentials stay local with selective disclosure). Extra MPC/proxy overhead and attestor liveness/collusion management are unnecessary for public HTTPS APIs.

</details>

For NanoFetch's detailed security boundaries and threat model, see [What the consumer trusts](docs/spec.md#what-the-consumer-trusts).

## Packages

Package paths marked **TODO** link to their design in the specification.

| Task | Package paths | Status |
| --- | --- | --- |
| Define a feed, pin CA roots, and check vectors | [packages/policies/](docs/spec.md#feed-definition-and-public-payload) | TODO |
| Fetch, sign, and prove an observation (Go + `gnark`) | [packages/tee/](docs/spec.md#from-request-to-verified-observation) | TODO |
| Verify an observation (EVM, Solana, off-chain SDK) | [packages/contracts/](docs/spec.md#3-verify-the-result), [packages/service/](docs/spec.md#3-verify-the-result) | TODO |
| Run and deploy a proof service (Hono + SST v3) | [packages/service/](docs/spec.md#proof-service-and-deployment), [sst.config.ts](docs/spec.md#deployment-templates) | TODO |

[Product and technical specification](docs/spec.md) · [Implementation plan](docs/implementation-plan.md) · [Complete package layout](docs/spec.md#planned-codebase)
