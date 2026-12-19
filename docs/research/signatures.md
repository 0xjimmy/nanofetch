# Receipt signatures and EVM costs

[Research guide](README.md) · [Receipt format](../protocol.md#receipt-encoding) · [Boot proof trial](proving.md#registration-trial)

The [current receipt](../protocol.md#receipt-encoding) has 176 bytes plus the payload before framing.
A session lookup supplies the key and proof separately. A hash-only registry still needs the key in calldata for verification.
Measure that cost separately from the API response size.

## Draft registry tests

Register a session once per chain. Supply the public key with later receipts unless the consumer already has it.
Verify the key hash, session times and BLS signature on each use. The [protocol](../protocol.md#on-chain-use)
stores both times in one mapping value. The registry never stores a full key.

Measure the full receipt transaction. Include base gas, calldata, the public key hash check, registry lookup,
time and payload checks, digest reconstruction, [hash to G1](../protocol.md#evm-receipt-verification) and the BLS pairing check.
Confirm that the contract runs SHA-256 expansion, both field reductions, both G1 maps and the point addition.
Report registration, receipt verification alone and verification with a state write as separate transactions.

The [19 December transactions](benchmarks/evm-gas.csv) used Solidity 0.8.30, IR, 200 optimizer runs,
Prague bytecode and EthereumJS VM 10.2.0 under Osaka rules. Each gas column gives the median for a separate transaction.
Registration includes proof verification, calldata and the first storage write. Do not add the direct check.

| Proof and registry | Proof bytes | Register calldata | Direct check gas | Register gas |
| --- | ---: | ---: | ---: | ---: |
| Full synthetic Groth16, original registry | 576 | 772 | 351,260 | 379,669 |
| Groth16 control with one commitment, draft registry | 576 | 740 | 351,272 | 379,393 |
| PLONK control with one commitment, draft registry | 1,184 | 1,348 | 400,415 | 428,541 |

- The first row uses three proofs from the [runner comparison](proving.md#runner-comparison).
  The other rows each use four arithmetic proofs with two public inputs. They omit Nitro validation.
  The smaller three-point controls in the CSV omit the required commitment checks.
- With a supplied public key, the full receipt transaction cost **170,137–170,142 gas** across the six draft controls.
  Including the first price write cost **192,334–192,339 gas** in total.
  The verifier rejected an expired session and a repeated update.
- In the Groth16 control with one commitment, the G1 point at the pairing call matched the independent calculation
  by noble-curves for the [example receipt](../examples/observation.json).
  The pairing check rejected separate changes to the payload, feed ID, start time and observation time.
- Budget one registration plus one signature check per use. Count each chain separately.
  Repeat on the final circuit with real boot evidence. Include deployment, chain fees and time to confirmation separately.

## Registration or portable verification

These are historical controls. The old trial sent a 256-byte public key, a 128-byte signature and 46 bytes of metadata and times.
Together they occupied 430 bytes. A 576-byte Groth16 proof increased the old portable field to 1,006 bytes.
The sample payload added 64 bytes. The new draft has no per-observation Groth16 field.

The [40-byte control](benchmarks/registration-benchmarks.csv) uses a disposable ES384 issuer over a short message.
It omits Nitro certificate parsing, PCR checks and hardware time. The test generated six credentials per backend
on an i7-9700F and used a fresh registry for each. The price signatures are real BLS signatures on synthetic data.

| Transaction | Groth16 gas | PLONK gas | Calldata bytes, Groth16 | Calldata bytes, PLONK |
| --- | ---: | ---: | ---: | ---: |
| Register only | 379,713 | 428,937 | 772 | 1,380 |
| Check portable result | 498,549 | 547,750 | 1,220 | 1,828 |
| Register and check first receipt atomically | 520,800 | 570,000 | 1,220 | 1,828 |
| Check a later receipt | 166,416 | 166,442 | 644 | 644 |
| Check a later receipt and write the first price | 188,806 | 188,832 | 644 | 644 |

Each cell uses the median across six submissions. The test used Solidity 0.8.30 with IR, optimization,
Prague bytecode and EthereumJS VM 10.2.0 under Osaka rules. Gas includes transaction base cost and calldata.
It excludes deployment, RPC, inclusion delays and any L2 data fee. The feed and clock were fixed.
The separate full synthetic registration used 379,675 gas. No trial combined a real AWS boot proof and live receipt.

For `n >= 1` verifications of the same credential on one chain, the control gives these estimates.

```text
portable(n)    = n * portableGas
preRegister(n) = registerGas + n * laterGas
atomic(n)      = atomicGas + (n - 1) * laterGas
feeETH         = totalGas * effectiveGweiPerGas / 1000000000
```

```mermaid
xychart-beta
    title "Estimated gas per check with atomic Groth16 registration"
    x-axis "Uses of one credential" [1, 2, 5, 10, 100, 360]
    y-axis "Gas per check" 0 --> 550000
    bar [520800, 343608, 237293, 201854, 169960, 167400]
```

For one use, portable verification costs 498,549 gas. For two uses, atomic registration costs 687,216 gas in total,
compared with 997,098 for two portable checks. At 100 uses, atomic registration averages 169,960 gas per check.
The chart rounds averages to whole gas units and excludes price writes.
A separate registration can complete before the first price request.

Repeat with the same compiler, statement, suite and verifier settings on each target.
Record valid and malformed calls, return data and replay. The control capped proof calls at 600,000 gas and BLS calls at 250,000.
Qualify both caps per network. A failed first signature must undo an atomic registration.

## Signature options

Earlier desktop tests used a different adapter and credential format.
Compare rows within this table only. The gas column includes a transaction with a known credential.
These CPU measurements exclude enclave execution and transport.

| Signature | Sign | Native check | Signature bytes | Gas |
| --- | ---: | ---: | ---: | ---: |
| secp256k1 | 0.023 ms | 0.034 ms | 65 | 35,055 |
| BLS12-381 G1 | 0.128 ms | 0.826 ms | 128 | 167,146 |
| BLS12-381 G2 | 0.320 ms | 0.920 ms | 256 | 210,571 |
| Experimental leanSPHINCS | 11.18 ms | 0.269 ms | 6,772 | 298,055 |
| SLH-DSA-SHA2-128s, experimental AVX2 | 137.25 ms | 0.237 ms | 7,856 | 978,190 |
| SLH-DSA-SHA2-128s, OpenSSL | 705.05 ms | 0.718 ms | 7,856 | 963,978 |

G1 reduced bytes and gas relative to G2 in this adapter. The secp256k1 control cost less than either BLS option.
Use G1 for the draft. Repeat the measurements with the new receipt and registry.
Measure key generation, signing in Nitro, signature transport, browser checks, EVM gas and Solana transaction limits.
Record the work required to convert compressed points before assuming a smaller encoding saves gas.

## Ethereum and post-quantum research

1. Test [FIPS 205 SLH-DSA](https://csrc.nist.gov/pubs/fips/205/final) under a new receipt profile.
   Measure signing latency, memory, signature length, verification and worst-case malformed inputs.
2. Test a [transparent boot proof](proving.md#hash-based-proofs) separately. Include the complete private statement and all wrapper assumptions.
3. For a hybrid trial, bind both keys to one credential and require both signatures on the same message.
   Pin the verification rules, activation and retirement. Reject a missing part.
4. Track [EIP-8141](https://eips.ethereum.org/EIPS/eip-8141) for frame transactions and
   [EIP-8288](https://eips.ethereum.org/EIPS/eip-8288) for proposed off-chain aggregation and block validity checks.
   Both are drafts. Establish scheme support, proof binding, availability and fees on the target network before budgeting savings.

A change in receipt signature leaves the boot proof, Nitro issuer, TLS authentication and chain security assumptions in place.
Review every dependency before making an end-to-end post-quantum claim.
