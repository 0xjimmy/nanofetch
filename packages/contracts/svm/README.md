# NanoFetch on Solana

Local tests use the [synthetic session](../../../docs/examples/registration.json),
[price receipt](../../../docs/examples/observation.json), and [shared proof](../testdata/proof.bin).
The disposable [verification key](../testdata/compact.key) does not certify Nitro evidence.
Do not deploy these pins. The test program ID consists of 32 bytes with value 35.

## Registration

All integers use unsigned big-endian encoding. The first instruction byte selects the operation.
Registration uses byte 0, the 32-byte key hash, two 8-byte times, and the 576-byte proof.
Pass these accounts in order.

1. The payer signs and must have a writable, empty system account.
2. The session PDA must be writable. Use seeds `[b"session", deploymentId, keyHash]` with the pinned program ID.
3. Pass the executable system program as read-only.

The registry verifies both pairing equations on each submission.
It stores exactly `issuedAtMs || expiresAtMs` in 16 bytes.
A matching retry leaves the account unchanged. A conflict fails.
The program can initialize a PDA that already holds lamports.

The build fixes the deployment, verification key digest, trust interval, revocation cutoffs, and lifetime cap.
In tests, trust starts at 1799913600000 ms and ends before 1800172800000 ms.
The example has no revoked keys or deployment. A cutoff change requires a new build of the registry and each linked consumer.
Each live check uses the Clock sysvar in whole seconds converted to milliseconds.

## Price update

Pass the payer, writable price PDA, system program, and read-only session PDA in order.
The price PDA uses `[b"price", feedId]`. This keeps the last accepted time across session changes.
Each instruction contains the operation byte, 176-byte receipt, 256-byte public key, and the following source.
For `keyset-v1`, insert the 32-byte ML-DSA leaf between the BLS public key and the source.
The program checks the key commitment and the BLS signature. The build fixes the binding for every instruction.

| Byte | Source | Remaining bytes |
| --- | --- | --- |
| 1 | Inline | 64-byte ABI tuple |
| 2 | Fifth account, read-only | 4-byte offset and 4-byte length |
| 3 | Reconstructed | 16-byte price and 8-byte trade time |

For a read-only check, use byte 4 with the same data as byte 1. Pass only the read-only session PDA.
This check has no replay state. A successful check cannot update the price.

The example accepts only the pinned feed and canonical `(uint128,uint64)` encoding.
The observation must follow 1800000000250 ms and the last accepted observation.
The maximum age is 30 seconds. Future skew is at most one second. A request can take up to ten seconds.
The price PDA stores the 8-byte observation time, 16-byte price, and 8-byte trade time.

## Rust interface

Enable `no-entrypoint` to link the verifier from another program.
Implement `Feed` for the expected ABI type. Fix the feed ID and maximum request duration in that implementation.
Use `payload_slice` for an account range. Pass that same slice to `verify_live` with the session account, receipt, key, and consumer limits.
The verifier checks the schema by decoding and encoding the payload again. It hashes the original slice.
Use only the returned values. Check the observation time against persistent stream state before any write.

## Build for release

Authenticate the manifest first. Set the following environment variables from the approved release.

| Variable | Value |
| --- | --- |
| `NANOFETCH_SVM_RELEASE_DIR` | Absolute path to the directory with the 1,440-byte `compact.key` |
| `NANOFETCH_SVM_KEY_BINDING` | `single-keccak256` or `keyset-v1` from the manifest |
| `NANOFETCH_SVM_PROGRAM_ID` | Program ID as 64 lowercase hex digits without a prefix |
| `NANOFETCH_SVM_DEPLOYMENT_ID` | `collector.deploymentId` as 64 lowercase hex digits with `0x` |
| `NANOFETCH_SVM_VK_SHA256` | SHA-256 of `compact.key` as 64 lowercase hex digits with `0x` |
| `NANOFETCH_SVM_TRUST_FROM_MS` | Inclusive trust start in Unix milliseconds |
| `NANOFETCH_SVM_TRUST_UNTIL_MS` | Exclusive trust end in Unix milliseconds |
| `NANOFETCH_SVM_MAX_TTL_SECONDS` | Session lifetime cap from 1 to 86,400 seconds |
| `NANOFETCH_SVM_REVOKED_AT_MS` | Optional deployment cutoff in Unix milliseconds |
| `NANOFETCH_SVM_REVOKED_KEYS` | Optional comma-separated list of `0x<64 lowercase hex digits>@<cutoff ms>` |

Run this command without `test-pins`.

```sh
cargo +1.95.0-sbpf-solana-v1.58 build --locked --target sbpf-solana-solana --release
```

## Local checks

Use Solana platform tools v1.58 and the host Rust toolchain.
Unset `NANOFETCH_SVM_RELEASE_DIR`. Run these commands in this directory. The VM script builds two programs with distinct disposable keys and bindings. It tests both in LiteSVM.

```sh
cargo test --locked
bash vm/test.sh
```

LiteSVM 0.18.6 uses Agave 4.3.2. Its default feature list includes the SIMD-0388 BLS12-381 syscalls.
The tests also activate the SIMD-0529 modular exponentiation syscall.
Receipt verification requires both features. Check activation on the target cluster before release.

The verifier uses zkcrypto XMD with the BLS basic domain and arkworks curve parameters.
It computes both square root candidates for each field element and checks the selected root.
It uses curve additions to clear the cofactor before the pairing syscall checks subgroup membership.
The native checks compare the message point with `blst`. They include a signed 65,536-byte ABI array.
The VM checks use signed transactions. They count the signature, account addresses, blockhash, compute budget instruction, and program instruction.
The VM disables transaction history so a repeated transaction reaches the program's replay check.

### Test transaction sizes and compute units

These measurements use one signer and a compute budget of 1,400,000 units.
Registration starts with an unfunded PDA. Each price write creates the price PDA.
The account test reads 64 bytes at offset 65,536 in a 70,000-byte account.
The figures exclude the cost to create or upload the payload account.

| Operation | Signed bytes | Compute units |
| --- | ---: | ---: |
| Register | 902 | 139,004 |
| Register the same session again | 902 | 133,537 |
| Verify only, inline | 740 | 953,898 |
| Verify and write, inline | 807 | 963,304 |
| Verify and write, account | 784 | 963,577 |
| Verify and write, reconstructed | 767 | 963,315 |
| Register the dual-key session | 902 | 139,002 |
| Verify only, dual-key inline | 772 | 954,864 |
| Verify and write, dual-key inline | 839 | 964,270 |

The VM tests disable each required feature separately. Without SIMD-0388, registration cannot create a session.
Without SIMD-0529, receipt verification cannot write a price.
These tests use a local runtime. They do not establish cluster availability or a production compute bound.
