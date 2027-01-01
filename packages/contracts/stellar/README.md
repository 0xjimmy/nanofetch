# NanoFetch on Stellar Protocol 30

Run the Stellar Hacks Full Orbit demo to buy a signed price for **0.01 Testnet USDC**.
The Soroban contract verifies one Groth16 proof per session. Each price update requires an ML-DSA-65 signature.

**Use Testnet accounts only.** The demo generates a synthetic price and a disposable gnark setup.
The circuit checks the two session ID limbs. It does not validate Nitro evidence.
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

## Live Protocol 30 Testnet run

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
