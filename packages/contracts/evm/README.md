# NanoFetch on the EVM

**Use the [shared fixtures](../README.md) for tests only.** The test circuit checks two public inputs.
It uses a disposable verification key and does not authenticate Nitro evidence.

## Run the tests

Use Node.js 24 and npm. Run these commands in `packages/contracts/evm`.
This package has its own lockfile. The tests use an in-memory EthereumJS VM and need no RPC endpoint.

```sh
npm ci --ignore-scripts
npm test
```

The tests compile the original [gnark export](../testdata/Verifier.sol) and a copy with strict return checks.
They pass the same [proof](../testdata/proof.bin) to both versions.
They compare the precompile inputs with [compact.key](../testdata/compact.key) and the G1 message point with noble-curves.
The tests remove precompiles and extend real outputs to check that verification fails.

## Pin the verifier

Use a chain that supports [EIP-2537](https://eips.ethereum.org/EIPS/eip-2537).
The gnark export writes precompile outputs over its inputs.
A call to an empty address can succeed without writing any bytes.
Use [strict-verifier.mjs](strict-verifier.mjs) on the approved export before compilation.
The script checks the expected call sites. It adds exact return lengths and requires both pairing results to equal one.

```sh
node strict-verifier.mjs < ../testdata/Verifier.sol
```

The command prints the source that the tests compile as `Verifier.sol`.
For a release, review the export and use the approved release key.
Pin the Keccak-256 hash of the **compiled runtime code** of the strict verifier in the trusted manifest.
Use the same compiler, settings and source paths. Do not use a proxy.
The registry pins the adapter address and its runtime hash. The adapter pins the gnark address and its runtime hash.
Both contracts check the code at construction and on each registration.
The verifier must implement `verifyProof(bytes,uint256[2])`. It must revert on failure and return no bytes on success.

## Prepare a release

Authenticate the manifest and review the release files first. Use a nonzero checksummed revoker address.

```sh
node release.mjs --dir "$release" --revoker "$revoker"
node release.mjs --dir "$release" --revoker "$revoker" --verifier "$verifier"
node release.mjs --dir "$release" --revoker "$revoker" --verifier "$verifier" --adapter "$adapter"
```

The first command checks the source and key digests and prints JSON with the bytecode and runtime hash.
Deploy `verifierBytecode`. Check its runtime hash against `verifierCodeHash`.
Supply the verifier address to the second command. Deploy `adapterDeployData`.
Check the adapter runtime hash against `adapterCodeHash`. Supply both addresses to the third command to get `registryDeployData`.

## Register a session

Configure [SessionRegistry](src/SessionRegistry.sol) with the deployment ID, list of proof pins,
maximum TTL in seconds, inclusive trust start, exclusive trust end and revocation authority.
Use Unix milliseconds for all timestamps.
The authority can move a key or deployment cutoff earlier. It cannot remove a cutoff or extend trust.

Read `sessions(keyHash)` first. Skip a matching entry and reject conflicting times.
Each pin contains a scheme ID, an adapter address and its runtime hash. Use Keccak-256 of the ASCII scheme name for the ID.
Call `register(proofSchemeId, keyHash, issuedAtMs, expiresAtMs, proof)` with the 576 original proof bytes.
Only a registry with one pin accepts the four-argument call without a scheme ID.
The registry derives the session ID. The gnark adapter splits it into two 128-bit inputs, high half first.
It verifies each submission, including a concurrent retry. It stores both times in one slot.

## Verify a price

Configure [PriceConsumer](src/PriceConsumer.sol) with the trusted registry, key binding, maximum age, future skew and initial cutoff.
Use milliseconds. The example pins the [price policy](../../../docs/examples/policy.json) and a 10-second request limit.
It derives the feed ID from the registry deployment and the fixed specification ID.
For a different policy, use [ReceiptVerifier](src/ReceiptVerifier.sol) with that policy's limits and canonical ABI checks.

Use binding 0 for `single-keccak256` and binding 1 for `keyset-v1`.
For binding 1, insert the 32-byte ML-DSA leaf at offset 432. The payload then starts at offset 464.
The contract checks the commitment and the BLS signature.
Concatenate these bytes in order for binding 0. The SDK function `encodePriceUpdate` builds the complete update call.

| Offset | Bytes | Content |
| --- | ---: | --- |
| 0 | 176 | Key hash, two big-endian uint64 times and G1 signature |
| 176 | 256 | EIP-2537 G2 public key in c0, c1 order |
| 432 | 64 | ABI tuple `(uint128 price, uint64 tradeTimeMs)` |

Call `verifyLive(data, observedAfterMs)` to read the price, trade time and observation time.
The signed observation must follow both cutoffs. This call does not change replay state.
Call `update(data)` to write a price. The observation must follow the initial cutoff and the last accepted observation across all keys.
Both calls require a live session and check trust at use. Neither accepts a history mode.
The contract checks observation age. Applications that need a separate trade time limit must check it before use.

## Local measurements

The tests use Solidity 0.8.30 with IR, 200 optimizer runs and Osaka bytecode.
EthereumJS VM 10.2.0 runs Osaka rules with the real precompiles.
Each row measures one signed legacy transaction on the shared example.

| Transaction | Gas | Calldata bytes | Signed transaction bytes |
| --- | ---: | ---: | ---: |
| Register and store the session | 395,345 | 740 | 846 |
| Verify the live receipt | 173,321 | 612 | 718 |
| Verify and write the first price | 195,237 | 580 | 686 |
| Register with a scheme ID | 395,943 | 772 | 878 |
| Register both keys with a scheme ID | 395,955 | 772 | 878 |
| Verify the dual-key receipt | 174,000 | 644 | 750 |
| Verify and write the first dual-key price | 195,988 | 612 | 718 |

Gas includes the transaction base cost and calldata. The last row includes verification.
The read-only call takes an extra cutoff argument.
The signed size uses `tx.serialize().length` with chain ID 1, a 5,000,000 gas limit and 10 gwei gas price.
Repeat these measurements with the release artifacts and target chain settings.
