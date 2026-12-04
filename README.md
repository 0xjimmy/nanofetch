# NanoFetch

**Verifiable data from public HTTPS APIs.**

NanoFetch is an open-source oracle that turns HTTPS responses into structured observations. A contract or application can check which endpoint supplied an observation, which request the enclave sent, and how it derived the result.

For a Binance `BTCUSDT` spot trade, the enclave returns the trading pair, price, decimal scale, and two timestamps. Binance supplies the trade time. The enclave records when it read the response. A settlement contract can check the pair and reject a stale trade before using the price.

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

## Packages

Package paths marked **TODO** link to their design in the specification.

| Task | Package paths | Status |
| --- | --- | --- |
| Define a feed and check its output | [packages/examples/feeds/](docs/spec.md#feed-definition-and-public-payload) | TODO |
| Fetch, sign, and prove an observation | [packages/enclave/](docs/spec.md#2-fetch-extract-and-sign), [packages/prover/](docs/spec.md#low-level-infrastructure-map), [packages/circuits/](docs/spec.md#from-request-to-verified-observation) | TODO |
| Verify an observation | [packages/sdk/](docs/spec.md#3-verify-the-result), [packages/verifier-evm/](docs/spec.md#3-verify-the-result), [packages/verifier-svm/](docs/spec.md#3-verify-the-result) | TODO |
| Run a proof service | [packages/gateway/](docs/spec.md#proof-service-and-deployment), [packages/infra/](docs/spec.md#deployment-templates) | TODO |

[Product and technical specification](docs/spec.md) · [Complete package layout](docs/spec.md#planned-codebase)
