# NanoFetch

**A trust-minimized oracle framework for public HTTPS APIs.**

NanoFetch turns public HTTPS responses into structured observations that an application can verify off-chain. An AWS Nitro enclave authenticates the origin, runs a fixed policy, and obtains a Nitro signature over the result. The EC2 parent generates Barretenberg proofs. The consumer pins the image measurements, policy, HTTPS CA digest, and verification keys. The upstream remains responsible for the accuracy of its data.

## Features

- **Verified observations.** Each result includes a Barretenberg observation proof and its Nitro certificate-link proofs. The verifier checks the proofs and the signed Nitro document.
- **Fixed & dynamic price feeds.** The policy package ships 18 BTC definitions across Binance, Lighter and Hyperliquid, and self-hosted operators can add or edit custom HTTPS feeds via `nanofetch.config.json` or live in the `/admin` panel.
- **One-command local sandbox & self-hosting.** Try everything locally with zero cloud accounts via `pnpm nf sandbox`, or deploy AWS prover-only or full AWS + Cloudflare stacks from the unified root [`sst.config.ts`](sst.config.ts) with `pnpm nf deploy`. [Self-Hosting Guide](docs/self-hosting.md)
- **Hosted proof gateway and web app.** The Cloudflare Worker serves the API, the Playground and browser verifier (`/demo`), the service status page (`/status`), and the developer guides (`/docs`). The Admin Panel (`/admin`) requires Auth.js email or passkey sign-in to manage feeds, payment settings, and API keys. [Gateway setup](packages/service/README.md)

## Quickstart & Self-Hosting

Try NanoFetch locally with **zero cloud accounts**:

```sh
pnpm install
pnpm nf sandbox
```

Deploy your own prover or full hosted oracle (requires authenticated AWS CLI, plus authenticated Wrangler for hosted tier):

```sh
pnpm sst:install
pnpm nf doctor --tier hosted --stage staging
pnpm nf deploy --stage staging --tier hosted --stop-after-verify
```

- [Self-Hosting Guide](docs/self-hosting.md) — deployment tiers, prerequisites, cost estimator, Admin Panel, CI/CD, and env/secret matrix
- [Variant Customization Guide](docs/variant-customization.md) — fork & launch custom feeds, payment networks (Base Sepolia, Base Mainnet, custom EIP-3009), branding, and domains
- [Operations & Day-2 Runbooks](docs/operations.md) — CA rotation, secret rotation, EIF/circuit upgrades, and troubleshooting
- [Autonomous Agent Runbook](docs/self-hosting-agent.md) & [`AGENTS.md`](AGENTS.md) — non-interactive `--json` CLI contracts and safety guardrails

## High-level infrastructure map

The gateway and native verifier run off-chain. Contract integrations are planned.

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
| **NanoFetch** | AWS Nitro TEE + CA roots | **Yes** | Any Nitro host or self | AWS, approved code, HTTPS CAs and origin | Any public HTTPS API *(1 source/proof)* |
| **Chainlink** | Vetted DON quorum + gov | **No** | Chainlink DON | DON quorum | Curated feeds *(multi-source)* |
| **Pyth** *(Core / Pro)* | Publishers + routers + DAO | **Relay only** | Pyth routers / streams | Publishers or routers | Curated feeds *(multi-source, 1 ms)* |
| **RedStone** | Whitelisted signers + AVS | **Relay only** | RedStone signers | Whitelisted signers | Curated feeds *(multi-source)* |
| **UMA** | Bonds + token voters | **Yes** *(bonded)* | Bonded watchers / DVM | >50% token voters | Any / subjective *(hours–days)* |
| **Primus zkTLS** | Attestor *(staked/TEE)* + CA roots | **Limited** | Attestor network | Prover + attestor | Public & private HTTPS *(1 source/proof)* |

<details>
<summary><strong>NanoFetch</strong> — TEE + ZK (AWS Nitro Enclaves)</summary>

- Any operator can run the approved image. Nitro attests the digest after the enclave authenticates the HTTPS origin and extracts the result.
- The consumer trusts AWS Nitro, the reviewed image and verifier, the selected CA roots, and the endpoint. The policy and image pins determine which evidence it accepts.
- Each observation carries a fresh Nitro document. The enclave performs one pre-handshake time read and obtains the observation document after extraction.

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
| Generate and verify fixed price policies and fetch HTTPS CA roots | [packages/policies/](packages/policies/) | Done (Stage 0) |
| Fetch and attest an observation in Go | [packages/tee/](packages/tee/) | Done (Stage 1 Verified on AWS Nitro) |
| Prove direct Nitro observations in ZK | [packages/circuits/](packages/circuits/) | Barretenberg on the EC2 parent |
| Verify an observation | [Native verifier](packages/circuits/), [Gateway](packages/service/), [Contract design](docs/spec.md#3-verify-the-result) | The gateway uses the native verifier to check the proofs and Nitro evidence. On-chain integration is pending. |
| Deploy the Nitro demo on EC2 | [TEE lifecycle](packages/tee/scripts/aws.sh), [Unified SST stack](sst.config.ts) | Done |
| Run a hosted proof gateway | [packages/service/](packages/service/), [Unified SST stack](sst.config.ts), [Self-Hosting CLI](scripts/nf.ts) | Done (Cloudflare Worker + Static Assets, D1, R2, Demo UI, Admin Panel) |

[Self-Hosting Guide](docs/self-hosting.md) · [Variant Customization](docs/variant-customization.md) · [Operations](docs/operations.md) · [Product and technical specification](docs/spec.md) · [Implementation plan](docs/implementation-plan.md)
