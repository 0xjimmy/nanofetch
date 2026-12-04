# NanoFetch

**A trust-minimized oracle framework for public HTTPS APIs.**

NanoFetch combines trusted execution environments (TEEs) and zero-knowledge (ZK) proofs to turn public HTTPS responses into verifiable, structured observations. A contract or application can verify which endpoint supplied an observation, which request the enclave sent, and how it derived the result, without trusting a centralized operator. At a high level, consumers only need to trust the TEE environment running the approved code and verifiers, an up-to-date HTTPS CA root bundle, and the responses of the target HTTPS endpoint.

Proofs are easy to generate on demand, either from servers anyone can spin up to accept payments or by spinning up your own as needed. Because verifiers enforce the same attestation and proof checks regardless of who ran the job, proofs are interchangeable across operators. This provides built-in redundancy and censorship resistance: if one server goes offline or refuses a request, callers can switch to another operator or self-host and produce a proof the same verifier accepts.

## Features

- **Attested HTTPS requests.** Published code in an AWS Nitro enclave authenticates the server, extracts the fields, and signs the payload. Consumers trust the upstream data, the selected certificate authorities, Nitro, and the approved code and verifiers.
- **Independent verification.** Anyone can run the approved enclave image and register its key with a zero-knowledge (ZK) proof. EVM contracts, Solana programs, and off-chain clients can check a ZK update proof or verify the enclave signature directly.
- **Price, funding, and custom feeds.** Feed definitions cover Binance, Lighter, and Hyperliquid. A declarative format maps fields from other public JSON APIs into typed payloads.
- **Hosted or self-hosted proofs.** The gateway serves fresh observations and archived proofs. AWS-only and AWS with Cloudflare deployments support free access, API keys, and x402 payments per request.

## High-level infrastructure map

An app can use the gateway or contact an independent prover directly. It can verify the result locally or submit it to a contract.

```mermaid
flowchart TD
    caller["App, agent, or relayer"]
    gateway["Hosted proof gateway"]
    operator["Operator's Nitro prover"]
    source["Upstream HTTPS API"]
    verifier["EVM, Solana, or<br/>off-chain verifier"]
    caller <-->|"Hosted request and result"| gateway
    gateway <-->|"Fresh proof job"| operator
    caller <-->|"Direct request and result"| operator
    operator <-->|"Authenticated HTTPS"| source
    caller -->|"Payload and evidence"| verifier
```

[Low-level infrastructure map](docs/spec.md#low-level-infrastructure-map)

## How NanoFetch compares

Every oracle relies on upstream data sources (either a single endpoint or an aggregate across multiple sources). Where oracle designs differ most is who produces and attests to the result, what consumers must trust, and whether anyone can run a prover themselves.

| Oracle / Model | What parties do & what is verified | Core trust assumptions | Permissionless / self-hostable proving | Strengths & trade-offs |
| --- | --- | --- | --- | --- |
| **NanoFetch** (TEE + ZK) | Any operator's AWS Nitro enclave fetches a public HTTPS API, extracts fields per a feed policy, and signs the payload. A Groth16 ZK registration proof binds the enclave key to Nitro attestation and the pinned CA bundle; updates verify via ZK proof or direct signature. | AWS Nitro TEE, approved enclave and verifier code, consumer-pinned CA roots, and the target HTTPS endpoint. No trust in the prover operator or gateway. | **Yes.** Anyone can run a prover (for payment or self-hosted); verifiers accept proofs interchangeably. | Any public HTTPS API via policy; strong redundancy and censorship resistance. Relies on AWS Nitro hardware, proves one endpoint per observation (apps can aggregate multiple feeds), and targets public APIs rather than private logins or 1 ms HFT. |
| **Chainlink** (Data Feeds & Data Streams) | Permissioned DON operators fetch from multiple aggregators/exchanges, reach off-chain OCR median consensus, and sign a report. Contracts check a threshold of DON signatures (push or pull). | Honest BFT quorum of vetted DON operators, Chainlink governance/config, and upstream aggregators. (Staking v0.2 adds downtime-alert slashing on ETH/USD, not TLS provenance proofs.) | **No.** Vetted node operators and curated feed onboarding. | Battle-tested multi-source aggregation, high uptime, and sub-second Data Streams. No cryptographic HTTPS provenance; cannot self-host proving or add arbitrary feeds permissionlessly. |
| **Pyth** (Core & Pro / Lazer) | First-party publishers sign quotes; routers aggregate and sign Merkle roots (3-of-5 quorum in upgraded Core/Pro; legacy Core used 13-of-19 Wormhole Guardians; early Lazer used DAO-pinned signers). Anyone can relay updates on-chain. | First-party publishers, router/signer quorum (or designated Lazer signers), and Pyth DAO governance managing trusted signers and publishers. | **Relaying yes; signing no.** Permissioned publishers, routers, and API-gated Pro/Lazer streams. | Millisecond-level latency (Pro/Lazer) and first-party multi-publisher aggregation with confidence intervals. No TLS provenance proof; cannot self-host proving or add arbitrary HTTPS feeds. |
| **RedStone** (Core / Classic & AVS) | Whitelisted data providers fetch from multiple sources and sign data packages. Contracts verify at least `uniqueSignersThreshold` (typically 3–5) whitelisted signers and take the median; EigenLayer AVS adds off-chain validation and slashing deterrence. | Honest threshold of whitelisted signers, whitelist governance, upstream sources, and AVS operators/slashing (where used). | **Relaying yes; signing no.** Whitelisted signer set and provider-managed feeds. | Gas-efficient pull/push models, broad long-tail DeFi coverage, and multi-source aggregation. Relies on a permissioned signer committee rather than cryptographic TLS provenance. |
| **UMA** (Optimistic Oracle + DVM) | Anyone posts a bonded claim on-chain. If undisputed during the challenge window (e.g., ~2 hours), it finalizes; disputes escalate to UMA tokenholder voting (DVM, ~24–48h+) where the losing bond is slashed. | Bond > profit from corruption, active honest disputers during the challenge window, and an honest >50% majority of UMA token voters. | **Yes** (anyone can propose or dispute with bonds). | Handles subjective or unstructured real-world events with no TEE dependency. Hours-to-days finality and capital bonds make it unsuitable for real-time feeds. |
| **Primus zkTLS** (MPC-TLS / Proxy-TLS) | Client and attestor jointly run MPC/interactive ZK over TLS (MPC-TLS) or route ciphertext through an attesting proxy (Proxy-TLS), then produce a ZK proof over the plaintext. | Target HTTPS server, CA roots, and an attestor not colluding with the prover (mitigated via staked attestors and/or TEE-hosted attestors). | **Limited.** Self-hosting a plain attestor allows trivial self-collusion, so verification still relies on a third-party attestor network or a TEE-attested attestor. | Built for private, user-authenticated Web2 data (credentials stay local with selective disclosure). Extra MPC/proxy overhead and attestor coordination are unnecessary for public HTTPS APIs. |

For NanoFetch's detailed security boundaries and threat model, see [What the consumer trusts](docs/spec.md#what-the-consumer-trusts).

## Packages

Package paths marked **TODO** link to their design in the specification.

| Task | Package paths | Status |
| --- | --- | --- |
| Define a feed and check its output | [packages/examples/feeds/](docs/spec.md#feed-definition-and-public-payload) | TODO |
| Fetch, sign, and prove an observation | [packages/enclave/](docs/spec.md#2-fetch-extract-and-sign), [packages/prover/](docs/spec.md#low-level-infrastructure-map), [packages/circuits/](docs/spec.md#from-request-to-verified-observation) | TODO |
| Verify an observation | [packages/sdk/](docs/spec.md#3-verify-the-result), [packages/verifier-evm/](docs/spec.md#3-verify-the-result), [packages/verifier-svm/](docs/spec.md#3-verify-the-result) | TODO |
| Run a proof service | [packages/gateway/](docs/spec.md#proof-service-and-deployment), [packages/infra/](docs/spec.md#deployment-templates) | TODO |

[Product and technical specification](docs/spec.md) · [Complete package layout](docs/spec.md#planned-codebase)
