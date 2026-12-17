# NanoFetch

[![ETHGlobal Finalist](https://img.shields.io/badge/ETHGlobal-Finalist-7C3AED?style=flat-square)](https://ethglobal.com/showcase/nanofetch-oex9o)

**A trust-minimized oracle framework for public HTTPS APIs.**

> **ETHGlobal Finalist:** NanoFetch was selected as an [ETHGlobal Finalist](https://ethglobal.com/showcase/nanofetch-oex9o).

NanoFetch turns a public HTTPS response into a typed observation backed by one 384-byte Groth16 proof. A caller selects a feed policy and supplies a challenge. A measured Go enclave running on AWS Nitro authenticates the origin over TLS 1.3, extracts the result, and obtains a Nitro attestation. Its EC2 parent proves the observation with `gnark`. Consumers pin one verification key alongside their own policy, CA bundle digest, enclave measurements, challenge, and clock—and verify on EVM, Solana, in the browser (WASM), or natively. Any operator can run the prover without registration.

[Website](https://nanofetch.dev) · [Docs](https://nanofetch.dev/docs) · [Playground](https://nanofetch.dev/playground) · [Status](https://nanofetch.dev/status) · [james@nanofetch.dev](mailto:james@nanofetch.dev)

## Architecture

> **v1 Refactor & Roadmap:** The repository is currently preparing a clean, minimalist **v1** reset (Solidity-ABI native payloads across EVM & SVM, 2-hash `trustId` + `specId` → `feedId`, fast 2-tier session-key proving, and a post-quantum `leanXMSS` + `leanVM` path). See the [v1 Planning Hub](docs/v1/README.md) and [v1 Issue Roadmap](docs/v1/issue-roadmap.md).

The proving backend runs on AWS EC2 with Nitro Enclaves behind a private VPC Lambda proxy (`NitroProverProxy`), and the hosted service runs on Cloudflare (Workers, D1, R2, and a Durable Object serving the API, web app, browser WASM verifier, and `/admin` panel from one origin). Callers can use the hosted gateway or contact a prover directly.

```mermaid
flowchart TD
    caller["App, agent,<br/>or relayer"]
    gateway["Cloudflare gateway<br/>(Workers, D1, R2, DO, UI & /admin)"]
    prover["AWS Nitro prover<br/>(VPC Lambda proxy -> EC2 + Nitro enclave)"]
    source["Upstream<br/>HTTPS API"]
    verifier["EVM, Solana, browser WASM,<br/>or native verifier"]
    caller <-->|"Hosted request and proof"| gateway
    gateway <-->|"Fresh proof job"| prover
    caller <-->|"Direct request and proof"| prover
    prover <-->|"Authenticated TLS 1.3"| source
    caller -->|"Payload and Groth16 proof"| verifier
```

See the [detailed request flow](docs/spec.md#request-to-proof-flow) and [technical specification](docs/spec.md).

## Proving backend & trade-offs

NanoFetch uses **Go + `gnark` Groth16 over BN254** (`zk-nitro-v3` / `nitro-direct-gnark-groth16-bn254-1`) on the EC2 Nitro parent to prove the full Nitro COSE signature, AWS Root-G1 certificate chain, PCR measurements, policy bindings, and extracted payload in a single proof.

- **Why Groth16 (BN254) today:** Constant 384-byte proofs, low on-chain verification cost on EVM and Solana, ~12 ms verification in browser WASM, and ~6.6 s warm proving on an AMD `c8a.4xlarge` Nitro host.
- **Current trade-offs:** Requires a circuit-specific Groth16 trusted setup ceremony and relies on classical (non-post-quantum) BN254 pairing assumptions.
- **Swappable proving scheme:** The enclave payload and policy commitments are decoupled from the proof profile (`evidenceKind` / `profileId`), so the proving backend can be replaced with a fast post-quantum scheme once one reaches practical proof sizes and on-chain/browser verification costs.

## Performance summary

Measured on 6 December 2026 on an AMD `c8a.4xlarge` Nitro Spot host against live Hyperliquid BTC mark-price observations (disposable verification key).

| Metric | Measured result |
| --- | --- |
| Proof size | `384 B` (single Groth16 proof) |
| Warm proving (100 sequential requests) | `6.62 s` p50 / `6.78 s` p95 (`6.99 s` p50 end-to-end) |
| EVM verification (Prague VM) | `390,988` gas (`361,824` execution) |
| Solana verification (LiteSVM) | `140,674` CU (`754 B` signed v0 tx) |
| Browser WASM verification (100 warm) | `12.4 ms` p50 / `26.2 ms` p95 |

See [wire format and full benchmarks](docs/nitro-proof.md) for methodology, artifact hashes, and host cost breakdown.

## Trust assumptions

A verified proof guarantees that an enclave running the pinned image authenticated the configured HTTPS endpoint, sent the exact policy request, and derived the payload from the response. Consumers rely on:

- **Upstream origin:** The HTTPS endpoint serves accurate data.
- **Pinned HTTPS CA roots:** The consumer's chosen CA bundle certifies the origin honestly.
- **AWS Nitro:** Hardware isolation protects the TLS session and AWS Nitro PKI attests the enclave measurements, timestamp, and digest.
- **Reviewed release & policy:** The consumer obtains expected `PCR0–PCR2`, feed policy bytes, CA digest, and verification key from trusted sources and enforces its own challenge and freshness window.
- **Proving system:** The Groth16 circuit is sound, the setup ceremony has at least one honest participant, and BN254 pairing assumptions hold.

For detailed security boundaries, CA rotation, and replay rules, see [What the consumer trusts](docs/spec.md#what-the-consumer-trusts).

## How NanoFetch compares

Every oracle relies on upstream data sources (either a single endpoint or an aggregate across multiple sources). The matrix below compares trust roots, operator dependencies, collusion surfaces, and data scope—expand any protocol for details.

| Oracle | Primary trust root | Self-host proofs | Liveness depends on | Party collusion risk | Data scope |
| --- | --- | --- | --- | --- | --- |
| **NanoFetch** | AWS Nitro TEE + CA roots + Groth16 | **Yes** | Any Nitro host or self | AWS, approved code, HTTPS CAs and origin | Any public HTTPS API *(1 source/proof)* |
| **Chainlink** | Vetted DON quorum + gov | **No** | Chainlink DON | DON quorum | Curated feeds *(multi-source)* |
| **Pyth** *(Core / Pro)* | Publishers + routers + DAO | **Relay only** | Pyth routers / streams | Publishers or routers | Curated feeds *(multi-source, 1 ms)* |
| **RedStone** | Whitelisted signers + AVS | **Relay only** | RedStone signers | Whitelisted signers | Curated feeds *(multi-source)* |
| **UMA** | Bonds + token voters | **Yes** *(bonded)* | Bonded watchers / DVM | >50% token voters | Any / subjective *(hours–days)* |
| **Primus zkTLS** | Attestor *(staked/TEE)* + CA roots | **Limited** | Attestor network | Prover + attestor | Public & private HTTPS *(1 source/proof)* |

<details>
<summary><strong>NanoFetch</strong> — AWS Nitro TEE + single Groth16 proof</summary>

- **What parties do:** Any operator runs the approved Go enclave image on AWS Nitro. The enclave authenticates the HTTPS origin, extracts the typed payload, and obtains a fresh Nitro attestation; the EC2 parent wraps the attestation and certificate chain into one 384-byte `gnark` Groth16 proof verified on EVM, Solana, browser WASM, or natively.
- **Trust assumptions:** AWS Nitro hardware and PKI, the reviewed enclave image and circuit, Groth16 setup + BN254 assumptions, the consumer's pinned CA bundle, and the upstream HTTPS origin.
- **Trade-offs:** Permissionless self-hosting for any public HTTPS API with compact on-chain and browser verification and no operator registration. Covers one HTTPS source per proof (multi-source aggregation happens in the consumer) and depends on AWS Nitro hardware and a classical Groth16 setup.

</details>

<details>
<summary><strong>Chainlink</strong> — Data Feeds &amp; Data Streams</summary>

- **What parties do:** Permissioned Decentralized Oracle Network (DON) operators fetch from multiple aggregators/exchanges, reach off-chain OCR median consensus, and sign a report. Contracts verify a threshold of DON signatures (push for Data Feeds, pull for Data Streams).
- **Trust assumptions:** Honest BFT quorum of vetted DON operators, Chainlink governance/config, and upstream aggregators. Chainlink Staking v0.2 adds downtime-alert slashing on ETH/USD rather than cryptographic TLS provenance proofs.
- **Trade-offs:** Battle-tested multi-source aggregation, high uptime, and sub-second pull latency on Data Streams. Operators and feed listings are permissioned, so callers cannot self-host proving or permissionlessly add arbitrary public APIs.

</details>

<details>
<summary><strong>Pyth</strong> — Core &amp; Pro</summary>

- **What parties do:** First-party publishers (exchanges, market makers) sign quotes. Independent routers aggregate prices and sign Merkle roots (3-of-5 quorum in Core/Pro). Anyone can relay signed updates on-chain.
- **Trust assumptions:** First-party publishers, the router/signer quorum, and Pyth DAO governance managing trusted signers and publishers.
- **Trade-offs:** Millisecond-level latency and first-party multi-publisher aggregation with confidence intervals. Signing, publishing, and feed listings are permissioned, Pro streams are API-gated, and updates do not carry TLS provenance proofs.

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

## Quickstart & self-hosting

Try NanoFetch locally with zero cloud accounts (simulated proofs, local gateway, web app at `/`, Playground at `/playground`, Docs at `/docs`, Status at `/status`, and `/admin` panel):

```sh
pnpm install --frozen-lockfile
pnpm nf sandbox
```

Or run the local gateway and Vite dev server against a deployed AWS Nitro stage (auto-wakes the stopped EC2 host on demand):

```sh
pnpm nf dev --stage production
```

Run the local verification suite and install the pre-commit hook:

```sh
pnpm hooks:install
pnpm check:local
```

Deploy your own AWS Nitro prover and Cloudflare hosted gateway (requires authenticated AWS CLI and Wrangler):

```sh
pnpm sst:install
pnpm nf doctor --tier hosted --stage staging
pnpm nf deploy --stage staging --tier hosted --stop-after-verify
```

The hosted gateway accepts API keys, x402, and MPP (default USD 0.01 per paid observation) and ships with 18 BTC feed policies plus live feed management in `/admin`.

- [Self-Hosting Guide](docs/self-hosting.md) — deployment tiers, prerequisites, cost estimator, Admin Panel, CI/CD, and env/secret matrix
- [Variant Customization Guide](docs/variant-customization.md) — fork and launch custom feeds, payment networks, branding, and domains
- [Operations & Day-2 Runbooks](docs/operations.md) — CA rotation, secret rotation, enclave/circuit upgrades, and host benchmarking
- [Autonomous Agent Runbook](docs/self-hosting-agent.md) & [`AGENTS.md`](AGENTS.md) — non-interactive `--json` CLI workflows and safety guardrails
- [Technical Specification](docs/spec.md) & [Observation Proof Format](docs/nitro-proof.md)

## Packages

| Package | Description |
| --- | --- |
| [Policies](packages/policies/README.md) | Fixed HTTPS feed definitions (18 BTC feeds), output schemas, policy validator/generator, and CA bundle tooling |
| [TEE](packages/tee/README.md) | Measured Go Nitro enclave, EC2 parent host, AWS fleet controller, and raw Nitro diagnostic verifier |
| [Circuits](packages/circuits/README.md) | Go `gnark` Groth16 circuit, resident prover worker, native/compact verifiers, browser WASM verifier, and EVM/Solana consumers |
| [Service](packages/service/README.md) | Cloudflare Worker gateway, x402/MPP/API-key payments, D1/R2 archive, Durable Object fleet queue, web app (`/`, `/playground`, `/docs`, `/status`), and Auth.js Admin Panel (`/admin`) |
