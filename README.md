# NanoFetch

[![ETHGlobal Finalist](https://img.shields.io/badge/ETHGlobal-Finalist-7C3AED?style=flat-square)](https://ethglobal.com/showcase/nanofetch-oex9o)

NanoFetch turns a public HTTPS response into a signed Solidity ABI value attested by AWS Nitro Enclaves.
One session proof certifies a 24-hour dual-key bundle (`BLS12-381` + post-quantum `ML-DSA-65`), reusable across policies on Base (EVM), Solana, Stellar Protocol 30, Node, and browsers.

[Specification](docs/README.md) · [Protocol](docs/protocol.md) · [HTTP API](docs/api.md) · [Nitro Operations](docs/nitro-operations.md) · [Website](https://nanofetch.dev)

---

## Architecture

```text
  Public HTTPS Origin
          │ TLS 1.3
          ▼
  ┌───────────────────────────────────────────────────────────┐
  │  AWS Nitro Enclave  (measured PCR0–PCR2 + pinned CA root) │
  │  • Generates 2 volatile keys on boot (24h TTL):           │
  │      bls12381-g1-min-sig-v1  +  ml-dsa-65-v1 (FIPS 204)   │
  │  • Commits both into 32 B keyHash (keyset-v1)             │
  │  • Runs bounded policy DSL + freshness guards → ABI bytes │
  │  • Signs every observation with BOTH keys (~1.2 ms)       │
  └──────────────┬──────────────────────────┬─────────────────┘
                 │ boot evidence (1× / 24h) │ signed receipt
                 ▼                          ▼
  ┌──────────────────────────┐   ┌────────────────────────────┐
  │ Ephemeral Prover (EC2 L4)│   │ Cloudflare Worker Gateway  │
  │ • 2^22 gnark Groth16     │   │ • Hono API, D1, R2, KV, DO │
  │ • 576 B proof (~4.7 s)   │   │ • x402 / MPP / API keys    │
  │ • Per-proof-type modular │   │ • Verifies hybrid receipts │
  └──────────────┬───────────┘   └──────────────┬─────────────┘
                 └──────────────┬───────────────┘
                                ▼
    Verify once per session, then check receipts anywhere:
    • Base (EVM)       — EIP-2537 BLS12-381 + immutable per-proof-type SessionRegistry
    • Solana (SVM)     — SIMD-0388 BLS12-381 (<1,232 B tx with keyset-v1)
    • Stellar (P30)    — CAP-0059 Groth16 + CAP-0087 native PQ ML-DSA-65
    • SDK / Browser    — Explicit sigSuite & proofScheme selection (no silent defaults)
```

1. **Boot once per 24h:** The Nitro enclave generates a volatile `BLS12-381` + `ML-DSA-65` key pair, binds both into a 32-byte `keyHash` (`keyset-v1`), and requests a Nitro attestation.
2. **Prove once per session:** An ephemeral GPU prover generates one 576-byte Groth16 registration proof over the Nitro certificate chain, PCRs, and session lifetime. New policies reuse the same session with zero new ZK proofs.
3. **Sign every observation:** The enclave fetches the HTTPS response, evaluates the policy DSL and timestamp guards, ABI-encodes the output, and signs the 32-byte receipt digest with both keys.
4. **Verify explicitly:** Consumers pin the deployment manifest and policy, register the session once per chain (or verify locally in the SDK/browser), and explicitly choose which signature suite (`bls12381-g1-min-sig-v1`, `ml-dsa-65-v1`, or hybrid) and proof scheme to verify.

---

## Run locally

Requires Node.js from [`.node-version`](.node-version), pnpm from [`package.json`](package.json), and Bun 1.5.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open [the app](http://127.0.0.1:5173) or [Builder / Playground](http://127.0.0.1:5173/playground).
The default [`nanofetch.config.json`](nanofetch.config.json) runs the local Cloudflare Worker (`Hono` API, D1, R2, KV, `PoolCoordinator` DO) without requiring AWS credentials or a live Nitro fleet.

### Verify with `@nanofetch/sdk`

```ts
import {
  BLS, GNARK, ML_DSA,
  createNanoFetchClient, createPolicyVerifier, createVerifierTrust,
} from "@nanofetch/sdk";

const trust = createVerifierTrust(manifestBody, manifestPins, { proofScheme: GNARK });
const verifier = await createPolicyVerifier(policy, trust);
const result = await client.observe({ policyHash: verifier.policyHash, observedAfterMs });
const session = await client.getSession(result.keyHash);

// Explicitly select the signature suite (BLS, ML_DSA, or [BLS, ML_DSA]) and proof scheme:
const live = verifier.verifyLive(result, session, { observedAfterMs }, {
  sigSuite: ML_DSA,
  proofScheme: GNARK,
});
```

See [packages/sdk/README.md](packages/sdk/README.md) and [docs/examples/policy.json](docs/examples/policy.json) for full examples.

---

## Check the workspace

Install Go, Rust with Cargo and rustfmt, and npm for the full suite.
The pre-commit hook runs `pnpm check:local` on the staged files.

```sh
pnpm install --frozen-lockfile
pnpm hooks:install
pnpm check:local
```

| Command | Scope |
| --- | --- |
| `pnpm check:local` | Pins, Go circuits, SDK, service, scripts, SST types, local Worker smoke test, `check:nitro`, and `check:contracts`. |
| `pnpm check:nitro` | Host scripts, Rust formatting, parent and enclave tests, and parent dependency isolation. |
| `pnpm check:contracts` | EVM, Solana, and Stellar Protocol 30 tests, including the x402 demo. |
| `pnpm check:app` | Fast SDK, service, scripts type-check, and local Worker smoke test (skips Go and SST). |
| `pnpm nf sandbox --smoke-test` | Build the service and verify assets, SSR pages, health, feeds, D1, and error handling in local `workerd`. |

[GitHub Actions](.github/workflows/ci.yml) runs `pnpm build` for pull requests, pushes to `main`, and manual runs.
Only pushes to `main` upload the web and server artifacts for the [deployment workflow](.github/workflows/deploy.yml).

---

## Repository map

| Path | Responsibility |
| --- | --- |
| [`packages/tee`](packages/tee) | Rust Nitro enclave (`BLS12-381` + `ML-DSA-65` signing, TLS, DSL, ABI), parent relay, VPC proxy, and prover fleet controller. |
| [`packages/circuits`](packages/circuits) | Go gnark `2^22` Nitro registration circuit, ceremony tools, and ICICLE CUDA prover. |
| [`packages/contracts`](packages/contracts) | On-chain registries & verifiers for [EVM](packages/contracts/evm), [Solana](packages/contracts/svm), and [Stellar Protocol 30](packages/contracts/stellar). |
| [`packages/sdk`](packages/sdk) | Pure ESM client, policy evaluator, ABI decoder, and explicit multi-suite / multi-proof verifier. |
| [`packages/service`](packages/service) | Cloudflare Worker API, D1/R2/KV archive, x402/MPP payments, and Preact web app. |
| [`scripts/nf.ts`](scripts/nf.ts) | Operations CLI (`doctor`, `secrets`, `deploy`, `fleet`, `destroy`, `sandbox`). |
| [`docs/`](docs/README.md) | Protocol, policy DSL, architecture, gateway, Nitro operations, and benchmark records. |
