# NanoFetch on Stellar Protocol 30

Verify NanoFetch Nitro sessions and post-quantum observations on Soroban using Protocol 30 primitives (CAP-0059 Groth16 on BLS12-381 and CAP-0087 native ML-DSA-65).
The Soroban contract verifies one Groth16 proof per session. Each price update requires an ML-DSA-65 signature.

**Use Testnet accounts only for the local demos.** The standalone demo generates a synthetic price and a disposable gnark setup.
The test circuit checks the two session ID limbs. It does not validate Nitro evidence.
Never use a demo verifier, test key, or demo price in production.

```mermaid
sequenceDiagram
    participant B as Bun buyer
    participant S as Demo seller
    participant F as x402 facilitator
    participant C as Soroban contract
    B->>C: Deploy with compact key, feed, trust window and revoker
    B->>C: Register session with gnark proof
    B->>C: Simulate valid, tampered and stale receipts
    B->>S: Request price
    S-->>B: HTTP 402 with Testnet USDC terms
    B->>S: Retry with signed transfer authorization
    S->>F: Verify and settle payment
    F-->>S: Settlement result
    S-->>B: Signed observation after settlement
    B->>C: consume_price
    C-->>B: Price and timestamps
```

## Build and test

Start at the repository root. Use Rust 1.91 or later, Stellar CLI 30.1.0, Bun, and Go 1.26.8 or later.
The [Stellar CLI](https://github.com/stellar/stellar-cli/releases/tag/v30.1.0) prepares the Wasm contract specification.
Use the CLI for the final build.

```sh
cd packages/contracts/stellar
rustup target add wasm32v1-none
cargo test -- --nocapture
stellar contract build
(cd demo && bun install --frozen-lockfile && bun run tsc && bun test)
cargo test --features wasm-test --test wasm -- --nocapture
cargo clippy --all-targets --features wasm-test -- -D warnings
```

The native tests verify the [shared proof](../testdata/proof.bin) with the [shared key](../testdata/compact.key).
That proof binds the BLS-only key hash in the [original session](../../../docs/examples/registration.json).
A dual-key session has a different hash and needs its own proof.

The [Wasm test](tests/wasm.rs) runs the Bun encoder and Go prover. It sends their XDR arguments to the compiled contract.
It checks registration, signature verification, stale data, invalid byte lengths, and replay.
The payment tests use a local facilitator stub. None of these tests sends a payment.

To replace the local test vectors, run `bun demo/fixtures.ts` from this directory.
The generator creates a new setup each time. It uses the [circuits module](../../circuits/go.mod) in read-only mode.
The file `testdata/sessions.bin` contains the compact key and three proofs in order.
They cover a dual key, a single ML-DSA key, and a second dual key for rotation.
The other two files contain public BLS data and sibling hashes.

## Run the Testnet demo

1. Create separate Testnet buyer and seller accounts. Fund both with XLM.
2. Add the Testnet USDC trustline to both accounts. Follow the [Stellar x402 guide](https://developers.stellar.org/docs/build/agentic-payments/x402/quickstart-guide).
3. Send at least 0.01 Testnet USDC to the buyer from the [Circle faucet](https://faucet.circle.com).
4. Run these commands in Bash from `packages/contracts/stellar`. Enter the seller's public address and the buyer's Testnet secret at the prompts.

```bash
(
  set -eu
  set +x
  read -r -p 'Seller Testnet public address (G...): ' X402_PAY_TO
  read -rs -p 'Buyer Testnet secret (S...): ' STELLAR_TESTNET_SECRET
  printf '\n'
  export X402_PAY_TO STELLAR_TESTNET_SECRET
  bun demo/testnet.ts
)
```

Each run uploads the Wasm file, deploys a new contract, and registers a fresh session.
The buyer pays the XLM transaction fees and has revocation authority.
The script checks the Testnet passphrase and Protocol 30 before deployment.
It caps fees at 5 XLM for the one-time Wasm upload and 1 XLM per contract operation.

The buyer and seller exchange HTTP requests and responses in one Bun process.
The [payment adapter](demo/payment.ts) uses x402 v2 and checks the asset, network, payee, and exact amount before signing.
It calls the facilitator over HTTPS. The seller releases a fresh price only after settlement.
The script prints the contract ID, transaction hashes, rejection results, and `Accepted price 400000100`.
If a request times out, check the transactions before you retry. Payment and consumption use separate transactions.

| Optional variable | Default or use |
| --- | --- |
| `STELLAR_RPC_URL` | `https://soroban-testnet.stellar.org` |
| `X402_FACILITATOR_URL` | `https://www.x402.org/facilitator` |
| `X402_BEARER_TOKEN` | Set only for a trusted facilitator that requires bearer authentication. |

## Run the live V1 showcase

`bun demo/live-v1.ts` buys a live curated NanoFetch V1 observation and consumes it on Stellar Protocol 30 Testnet.
The contract must already be built. Set `NANOFETCH_API_URL` and `STELLAR_TESTNET_SECRET`.
Identify the feed with `NANOFETCH_POLICY_HASH` or `NANOFETCH_FEED_SYMBOL` such as `BTC` or `XLM`.
If `NANOFETCH_API_KEY` is unset, the script pays the gateway `stellar:testnet` x402 challenge.
If `STELLAR_CONTRACT_ID` is unset, the script uploads Wasm, deploys a contract pinned to the live `deploymentId`, compact key, policy feed, and `keyset_v1`, then registers the Nitro session.
The live origin must publish the 1,440-byte compact key, or `NANOFETCH_COMPACT_KEY` can supply it.
Never print the Testnet secret or API key.

## Verification rules

The constructor pins one deployment, one price feed, a verifier key, the key mode, and time limits.
Authenticate these inputs and the contract address before you trust an instance.
The caller cannot replace them after deployment.

- [Registration](src/proof.rs) uses CAP-0059. It swaps the compact key's G2 components to c1 then c0.
  The 576-byte proof already uses that order. The contract checks the Pedersen proof separately.
  It reduces Keccak-256 of the raw commitment modulo Fr. It uses the two big-endian session ID halves in high-to-low order.
- [The registry](src/registry.rs) stores immutable session times by key hash. It checks the trust window and revocation cutoffs at registration and on each read for verification.
  Only the revoker can lower a cutoff. Pass `None` to revoke the deployment.
- [The receipt verifier](src/receipt.rs) checks the [NanoFetch digest](../../../docs/protocol.md#sign-an-observation).
  For `keyset_v1 = true`, supply the BLS leaf and the 1,952-byte ML-DSA key.
  The root binds the BLS leaf first. For single-key mode, omit the sibling.
  CAP-0087 verifies the 3,309-byte signature over the raw digest with context `nanofetch:receipt:v1`.
- The ledger clock uses seconds. The contract converts it to milliseconds.
  The demo permits a 10-second request, a 30-second observation age, and 1 second of future skew.
  The session lasts 24 hours. Expiry and revocation cutoffs are exclusive.
- [The price decoder](src/price.rs) accepts a 32-byte curated `uint128` payload or two ABI words with zero padding for `uint128` and `uint64`.
  A 32-byte payload has no separate exchange trade timestamp, so `trade_time_ms` is `0`.
  Only `consume_price` advances the observation time. It requires a strict increase across all session keys.
  Both `verify_observation_mldsa65` and [`verify_observation_bls`](src/bls.rs) are read-only.
  The BLS verifier accepts the dual-key mode only.

## Local resource estimates

Rust 1.98.1 and Stellar CLI 30.1.0 produced a 15,432-byte optimized Wasm file.
The tests reset `env.cost_estimate().budget()` before each call. These figures exclude network fees.
Fresh proofs can change the scalar reduction cost.

| Protocol 30 call | Execution | CPU instructions | Memory in bytes |
| --- | --- | ---: | ---: |
| `register`, shared proof | Native | 70,224,632 | 632,527 |
| `register`, dual key | Native | 70,224,632 | 632,527 |
| `consume_price`, deterministic signature, first write | Native | 2,857,739 | 133,612 |
| `consume_price`, randomized signature, update | Native | 2,868,918 | 136,139 |
| `verify_observation_mldsa65` | Native | 2,814,064 | 114,735 |
| `verify_observation_bls` | Native | 26,897,512 | 220,702 |
| `register`, fresh dual key | Wasm | 70,932,356 | 1,911,874 |
| `consume_price`, first write | Wasm | 3,425,979 | 1,412,530 |

## Live Protocol 30 Testnet runs

### Live NanoFetch V1 (`https://nanofetch.dev` AWS Nitro + L4 CUDA → Stellar Protocol 30 Testnet)

Verified end-to-end on Stellar Testnet Protocol 30 (2 Jan 2027) using `bun demo/live-v1.ts` against live [`https://nanofetch.dev`](https://nanofetch.dev) (real `c6g.large` AWS Nitro Enclave collector + ephemeral `g6.xlarge` L4 CUDA `2^22` Groth16 session prover, deployment `0x3719ada0379b347c8cbb207774a0e181573dd6c5bdc0198775e154dcd6db2a8e`, session `0xcbea0bdad24a10d757523b81ecc36e7b6cbe54e9704d0bf523ed21841ee674f2`, feed `XLM/USD perpetual mark` `0xd5551508efd40f8773ac72960a0451953c2bcb79f75ab6fb562c6bbcfc63bcdf`):

| Step | Ledger | Fee charged | Record |
| --- | ---: | ---: | --- |
| Contract ID | — | — | [`CANAVFZUHRSBFSRUTQGXL5DI6VOCI22RB5NGCSV2CGMU24DPL27BWPWA`](https://stellar.expert/explorer/testnet/contract/CANAVFZUHRSBFSRUTQGXL5DI6VOCI22RB5NGCSV2CGMU24DPL27BWPWA) |
| Wasm upload (`eec0d3...2e1f`, 15,793 B) | `6556564` | `3.0445377 XLM` | [`5e90d58d2442b15bcbafff34d389ee0fadfa891d4c10c105456ae946d20ed1ce`](https://stellar.expert/explorer/testnet/tx/5e90d58d2442b15bcbafff34d389ee0fadfa891d4c10c105456ae946d20ed1ce) |
| Deploy (pinned to live Nitro `deploymentId`) | `6556565` | `0.0494748 XLM` | [`52bfbe489767f7e7b928d592328b5764c4630ab0e65331df3627b17fe3e8284b`](https://stellar.expert/explorer/testnet/tx/52bfbe489767f7e7b928d592328b5764c4630ab0e65331df3627b17fe3e8284b) |
| x402 v2 sponsored `0.01 USDC` settlement (`https://nanofetch.dev`) | `6556566` | `0.0011729 XLM` (sponsored) | [`6b1a5abfdbb93f93f211d320625df8ba642658d36803447366d0162d18847be8`](https://stellar.expert/explorer/testnet/tx/6b1a5abfdbb93f93f211d320625df8ba642658d36803447366d0162d18847be8) |
| `register` (`CAP-0059` real `2^22` Nitro Groth16 proof) | `6556567` | `0.0076238 XLM` | [`2f2ff95b8a6178c1c10d6abbf80b944e2023de658a8657328f1987dbdd159f53`](https://stellar.expert/explorer/testnet/tx/2f2ff95b8a6178c1c10d6abbf80b944e2023de658a8657328f1987dbdd159f53) |
| Fail-closed RPC simulations | — | — | Rejected tampered ML-DSA-65 signature & rejected stale receipt (>60 s, `Error(Contract, #9)`) |
| `consume_price` (`CAP-0087` ML-DSA-65 → `$0.10744000` XLM/USD) | `6556568` | `0.0052485 XLM` | [`5ed3e759cc5ed12bfd0789974e494b50c7a822572f83ba9f401e432aac4d0129`](https://stellar.expert/explorer/testnet/tx/5ed3e759cc5ed12bfd0789974e494b50c7a822572f83ba9f401e432aac4d0129) |

On-chain `latest()` verified after live settlement: `price = 10744000` (`$0.10744000` XLM/USD), `observed_at_ms = 1798806455879`, `trade_time_ms = 0`. Note: the initial `v1-2027-01-01` `2^22` Groth16 keys use a fast single-contributor bootstrap setup; upgrading to the formal multi-party Filecoin `challenge_19` Powers-of-Tau ceremony is tracked in [#63](https://github.com/0xjimmy/nanofetch/issues/63).

### Standalone disposable Testnet demo (`bun demo/testnet.ts`)

Verified end-to-end on Stellar Testnet Protocol 30 (1 Jan 2027) using `bun demo/testnet.ts`:

| Step | Ledger | Fee charged | Record |
| --- | ---: | ---: | --- |
| Contract ID | — | — | [`CBIKWTSUPR6HOBE64X3JMLPLL22VJDNPOBWTBQT5K22AS3JXX4D4FF5K`](https://stellar.expert/explorer/testnet/contract/CBIKWTSUPR6HOBE64X3JMLPLL22VJDNPOBWTBQT5K22AS3JXX4D4FF5K) |
| Wasm upload (`c5b3e1...c566`, 15,432 B) | `6554622` | `2.9847327 XLM` | [`5d2c197d0f9407951cc2c60d50fb34ecba8697e911e0e0e4ebdc34735e4d5a6f`](https://stellar.expert/explorer/testnet/tx/5d2c197d0f9407951cc2c60d50fb34ecba8697e911e0e0e4ebdc34735e4d5a6f) |
| Deploy | `6554623` | `0.0494748 XLM` | [`e0fd084992f4f6ffb1a27565ec4494a654e4cc8cc191736a6107358d8e3900c0`](https://stellar.expert/explorer/testnet/tx/e0fd084992f4f6ffb1a27565ec4494a654e4cc8cc191736a6107358d8e3900c0) |
| `register` (`CAP-0059` Groth16 BLS12-381) | `6554624` | `0.0076238 XLM` | [`a3dd608fba719cf2404cc32fde8d88e91a1a22345f38ff910096d3eaa6454697`](https://stellar.expert/explorer/testnet/tx/a3dd608fba719cf2404cc32fde8d88e91a1a22345f38ff910096d3eaa6454697) |
| Fail-closed RPC simulations | — | — | Rejected tampered ML-DSA-65 signature & rejected stale receipt (>30 s, `Error(Contract, #9)`) |
| x402 v2 sponsored `0.01 USDC` settlement | `6554627` | `0.0011730 XLM` (sponsored) | [`9a74792631e5d237d9fe88e64ad096fd0d42d669bdb9a3d1634cd24ca45487ac`](https://stellar.expert/explorer/testnet/tx/9a74792631e5d237d9fe88e64ad096fd0d42d669bdb9a3d1634cd24ca45487ac) |
| `consume_price` (`CAP-0087` ML-DSA-65 → `400000100`) | `6554628` | `0.0052585 XLM` | [`a4d5f35f0b2c5576a5a5ab2450e55eff17101f330ab95007afde28043bf874c7`](https://stellar.expert/explorer/testnet/tx/a4d5f35f0b2c5576a5a5ab2450e55eff17101f330ab95007afde28043bf874c7) |

On-chain `latest()` verified after settlement: `price = 400000100`, `observed_at_ms = 1798796798000`, `trade_time_ms = 1798796797700`; seller received `0.0100000 USDC`.
