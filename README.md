# NanoFetch

NanoFetch turns an HTTPS response into a typed observation. A caller selects a feed policy and supplies a challenge. A Go enclave checks the TLS connection and encodes the result. Its EC2 parent proves the observation with gnark. Consumers pin one verification key and use their own policy, challenge and clock. An operator needs no registration.

This branch defines the proof format and consumer implementations. Production parameters, an independent constraint review and hardware qualification are pending. Cloud deployment requires the release pins.

## Run locally

```sh
pnpm install --frozen-lockfile
pnpm hooks:install
pnpm check:local
```

The hook runs the package tests, builds, infrastructure check and sandbox smoke test on the staged files. If you have other changes, it checks a separate copy of the index. Install it once per clone. Run `pnpm build:local` to build the web app, gateway worker, Linux parent, enclave executable, native proof tool and browser verifier. The command prints the output directory and writes SHA-256 checksums. Use `pnpm proof:qualify` on a build machine for a circuit change. [Circuit qualification](packages/circuits/README.md)

The local sandbox exercises the gateway, archive and UI with simulated evidence. Use the hardware fixtures in the circuit package to test the relation.

## Packages

| Package | Responsibility |
| --- | --- |
| [Policies](packages/policies/README.md) | HTTPS requests, output types and CA bundle |
| [TEE](packages/tee/README.md) | Measured fetch, Nitro attestation, EC2 parent and reference verification |
| [Circuits](packages/circuits/README.md) | Constraints, prover, native verifier, browser and chain consumers |
| [Service](packages/service/README.md) | Cloudflare gateway, payments, fleet control, archive, demo and administration |

The hosted gateway accepts API keys, x402 and MPP. The configured price is USD 0.01 per paid observation. The feed catalog includes 18 BTC policies. See the [specification](docs/spec.md), [wire format](docs/nitro-proof.md), [self-hosting guide](docs/self-hosting.md) and [operations guide](docs/operations.md).
