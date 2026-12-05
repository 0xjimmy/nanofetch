# ProveKit for NanoFetch observations

A prepared prover can produce a native Spartan/WHIR proof for a NanoFetch observation in under 10 seconds on EC2. Use one feed and leaf key for the smallest host. Use the generic circuit when the same verification key must accept new Nitro leaf keys. It accepted three different leaf keys in the tests. The Nitro parent uses these circuits when a caller requests ZK evidence.

## Integrated prove command on c8g.2xlarge

Three runs of the warm prove command took **6.520, 6.507 and 6.461 seconds**. The test replayed the archived hardware signature at the signed time. The worker ran on seven Graviton cores. The caller already had all four certificate links. Each run made a new proof, checked its public inputs, verified it and encoded the response. The responses were 1,329,972–1,335,772 bytes. These times exclude the upstream HTTPS fetch, HTTP transport and independent consumer verification.

With no prepared or cached links, proving and verifying all four certificates took another 22.02 seconds. Release preparation does this work for the template chain. For the generic fallback test, loading the generic proving key, proving and verifying one observation took 12.06–12.16 seconds. Returning four already stored link proofs added 1.58–1.60 seconds for their checks. The generic test used a new worker process each time. All three test runs verified the full and cached responses and rejected a changed observation proof.

## Smallest tested host under 10 seconds

**Use c8g.xlarge for the leaf-and-feed profile.** It has four Graviton vCPUs and 8 GiB of memory. The worker used three cores. Its 12 separately verified proofs took **8.601 s median**, ranging from 8.290 to 8.673 s. The test replayed one hardware-signed document. At the Sydney on-demand price of $0.2076/hour, median request plus key copy costs about **$0.50 per 1,000 proofs** at full utilization. A continuously running instance costs $4.98/day before storage or network charges.

| Actual instance | Profile | Prover cores | Recorded proofs | Median request | Maximum |
| --- | --- | ---: | ---: | ---: | ---: |
| c8g.large | leaf-feed | 1 | 3 | 17.238 s | 17.262 s |
| c8g.xlarge | leaf-feed | 2 | 3 | 10.421 s | 10.424 s |
| c8g.xlarge | leaf-feed | 3 | 12 | 8.601 s | 8.673 s |
| c8g.xlarge | generic | 3 | 3 | 14.511 s | 14.543 s |
| c8g.2xlarge | leaf-feed | 6 | 3 | 6.178 s | 6.213 s |
| c8g.2xlarge | leaf-feed | 7 | 3 | 5.937 s | 5.980 s |
| c8g.2xlarge | generic | 7 | 3 | 9.487 s | 9.509 s |
| c8i.xlarge | leaf-feed | 2 | 1 | 12.762 s | 12.762 s |

The c8g.large is the smallest enclave-capable C8g size. The sizing runs used actual instances, CPU affinity and a process memory limit that left 768 MiB of reported RAM outside the worker group. The four-core, three-prover-core setup requires a one-vCPU enclave. AWS supports this allocation on Graviton. The bootstrap selects the native architecture. Graviton needs an arm64 proof release and independently approved arm64 enclave measurements. For the existing architecture, the c8i.2xlarge benchmark measured a 6.97 s warm median with two vCPUs reserved. [AWS enclave CPU allocation](https://docs.aws.amazon.com/enclaves/latest/user/nitro-enclave-cli-install.html) · [Host build](../../tee/build/start-host.sh) · [Worker samples](worker-results.csv)

For a feed that rotates its leaf often, c8g.2xlarge with seven prover cores kept one generic key under 10 s across three signed inputs. The same size brought the leaf-and-feed profile to just under 6 s. A hardware or image change requires a fresh trusted measurement set before using a specialized key.

## Running costs in Sydney

Prices are USD as of 5 December 2026. Each host estimate includes one public IPv4 address at $0.005/hour and the project’s 30 GiB gp3 disk at $0.096/GB-month. Those add about $0.22/day using a 30-day month. The busy estimate assumes sequential proofs, a warm verified certificate cache and continuous demand. It includes the measured next-key copy or disk reload. It excludes verifier work on a separate consumer, initial setup, traffic, tax and settlement gas. [EC2 pricing](https://aws.amazon.com/ec2/pricing/on-demand/) · [EBS pricing](https://aws.amazon.com/ebs/pricing/) · [Public IPv4 pricing](https://aws.amazon.com/vpc/pricing/)

| Instance | Circuit | EC2/day | Host/day | Host/1,000 proofs when busy | Host/proof at 1,000/day |
| --- | --- | ---: | ---: | ---: | ---: |
| c8g.large | leaf and feed | $2.49 | $2.71 | $0.55 | $0.00271 |
| c8g.xlarge | leaf and feed | $4.98 | $5.20 | $0.52 | $0.00520 |
| c8g.2xlarge | leaf and feed | $9.96 | $10.18 | $0.71 | $0.01018 |
| c8g.2xlarge | generic | $9.96 | $10.18 | $1.14 | $0.01018 |
| c8i.2xlarge | leaf and feed | $11.75 | $11.96 | $1.14 | $0.01196 |
| c8g.4xlarge | leaf and feed | $19.93 | $20.15 | $1.46 | $0.02015 |
| c8g.4xlarge | generic repeat run | $19.93 | $20.15 | $2.31 | $0.02015 |
| c8g.8xlarge Spot | leaf and feed | $18.54 | $18.75 | $1.03 | $0.01875 |
| c8g.8xlarge Spot | generic | $18.54 | $18.75 | $1.49 | $0.01875 |

For a continuously available host, divide the full daily host price by the actual number of completed proofs. For example, c8g.xlarge at 100 proofs/day costs about $0.052 per proof. At 1,000/day it costs about $0.00520. The fully busy estimate is about $0.00052 per proof. Spot prices can change and interruptions can add time.

## Measurements on 5 December 2026

The table shows median warm prove time for three samples in AWS Sydney. The timer starts with a decoded key and an input TOML file. It includes witness solving, proving and writing the binary proof. It excludes the HTTPS fetch, Go evidence conversion, key refill, verification and network transfer. The generic and feed rows use three signed observations with three different leaf keys. Each leaf-specific row repeats one signed observation and produces a fresh proof each time. Two vCPUs were available for enclave work on these hosts. Tests replayed signed evidence on the parent host.

| EC2 instance | Prover threads | Generic | Feed | Leaf | Leaf and feed | Linux on-demand USD/hour |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| c6i.xlarge | 2 | 33.12 s | — | 31.89 s | — | 0.222 |
| c6i.2xlarge | 6 | 16.11 s | — | — | — | 0.444 |
| c8g.2xlarge | 6 | 10.24 s | — | 9.57 s | — | 0.4152 |
| c8i.2xlarge | 6 | 11.62 s | — | 10.84 s | 6.97 s | 0.48952 |
| c8g.4xlarge | 14 | 7.58 s | 7.54 s | 6.98 s | 4.98 s | 0.8304 |

Across 67 recorded generic proofs on c8g.4xlarge, the warm median was **8.029 s**, p95 **8.088 s**, and the maximum **8.097 s**. All 67 proofs finished within 10 s. Each proof verified. The recorder retained 34 and 33 proofs of two signed inputs. The last batch of the planned 100 has no retained samples. This measures variation in prover work for archived inputs. It does not establish p95 for a live observe request. Median disk key reload took 1.895 s. Median native cryptographic verification took 0.550 s. At full utilization, disk reload plus prove time at the medians costs about $2.29 per 1,000 at the on-demand rate.

The 14-thread leaf-and-feed samples ranged from 4.94 to 5.02 s. Feed specialization alone saved 39 ms at the median. With a 7-core affinity limit on the same host, the generic samples took 9.37–9.59 s. With six cores, the feed profile took 9.96–10.12 s. These affinity tests share the larger host's cache and memory. BLAKE3 saved 78 ms at the generic median on c8g.2xlarge. The benchmark retained the stock WHIR parameters for the deployment candidate.

Local measurements with the leaf-and-feed worker put the next key copy at 67–84 ms over four copies. The disk-loaded comparison took 1.00–1.19 s for four reloads on the same machine. The resident worker used 1.67 GiB peak RSS in that test. The EC2 harness reloaded each proving key before the request timer. The per-proof CSV values for `key_reload_ms` measure disk deserialization. `native_verify_ms` excludes the verifier key load. [EC2 samples](results.csv) · [EC2 billing](https://aws.amazon.com/ec2/pricing/on-demand/)

**Resident worker on Spot.** A c8g.8xlarge ran the shipped worker with 30 of its 32 cores and a CPU-native Rust build. Request-to-file time included stdin, proving, publishing the binary proof and reading the response. The same generic key took 6.628, 6.680 and 6.755 s across the three signed documents. A fixed leaf and feed took 4.614, 4.648 and 4.680 s for three new proofs of one document. All 18 proofs across the 30-, 14- and 6-core tests passed independent native verification. [Worker samples](worker-results.csv)

The instance's observed Spot price was $0.7724/hour in ap-southeast-2a. At that rate the generic median plus key copy costs about $1.47 per 1,000 proofs at continuous use. The leaf-and-feed figure is $1.02. Both estimates exclude idle time, interruptions, external verification, certificate registration, storage and transfer. A resident c8g.4xlarge at $0.8304/hour costs $19.93 each day before these other costs. [EC2 On-Demand pricing](https://aws.amazon.com/ec2/pricing/on-demand/) · [EC2 Spot pricing](https://aws.amazon.com/ec2/spot/pricing/)

**Browser.** Linux Chrome 158 ran the rebuilt WASM in a cross-origin-isolated Web Worker with two WASM threads. With assets in memory, the generic key took 862 ms to prepare. Three proof checks took 1,281, 1,237 and 1,811 ms. The leaf-and-feed key took 662 ms to prepare. Its checks took 809, 766 and 758 ms. The chain link took 682–690 ms per proof after key preparation. All four observation profiles and one chain link passed the smoke checks. A cold generic client needs about 4.54 MB of WASM, a 19.78 MB key and a 1.05 MB JSON proof before HTTP compression. Asset download, WASM startup and mobile devices need separate measurements. Native builds running on the same workstation increased the browser times.

## What changes between requests

The observation proves one ES384 signature. Four separate proofs establish the certificate chain. The caller owns the verified chain cache. It can reuse a verified chain prefix. It must check the trusted root, link order, validity interval and final leaf binding against the new observation. A cache hit skips the corresponding proofs. Every observation still requires a new signature check, witness, commitments and proof. A new timestamp, result or challenge changes the statement. [NanoFetch proof flow](../README.md)

| Profile | Constants in the observation circuit | Constraints | Witnesses | Verification key |
| --- | --- | ---: | ---: | ---: |
| Generic | Protocol constants | 1,538,582 | 2,806,566 | 19.78 MB |
| Feed | Root, PCR0–2, feed header and result width | 1,377,958 | 2,485,588 | 17.33 MB |
| Leaf | Leaf key and signed document template | 1,200,074 | 2,224,487 | 14.97 MB |
| Leaf and feed | Leaf template, root, feed header and result width | 1,004,954 | 1,834,830 | 12.40 MB |

The leaf template keeps the signed timestamp, user data and nonce variable. The signature scalars remain request inputs. The circuit checks the template bytes, signed length and zero padding. It calculates SHA-384 and verifies P-384. The feed header fixes the first 130 canonical payload bytes. The result, challenge and observation times stay variable. The leaf-and-feed circuit brings both WHIR witness halves below 2²⁰ elements. The generic and feed-only keys survive certificate rotation. The leaf profiles require a new trusted key when the signed template changes.

A profile of one specialized circuit on the local six-thread run spent 23.1 of 26.2 seconds in `prove_with_witness`. That work happens after Noir generated the witness. The two commitment phases took 5.71 s and 3.67 s. Moving witness preparation off the request path alone has limited room on this circuit. Reducing the R1CS for P-384 and SHA-384 is a better experiment than adding cores. The current WHIR halves have 925,232 and 909,598 witness values. Both must shrink by about 43% to fit below 2¹⁹. Crossing that boundary is a research target. The timing gain needs a measurement.

Treat each specialized verification key as a policy decision. The consumer must pin a key it approved independently. Circuit constants can disclose the feed or signer. Publish the digest in the consumer's trusted release. A new preparation can produce a different key even with the same source. Use matching prover and verifier artifacts. Preparing a fresh leaf-and-feed key took 230 s in one CLI run on the local workstation. On rotation, the generic key can serve requests while the consumer prepares and approves the new specialized key.

## Run a proof

Use Linux, Go from the circuit module, Python 3.11 or later, and Rust nightly 2026-03-04. Use the CLI built from ProveKit v1.0.3. It embeds Noir 1.0.0-beta.26. Point `PROVEKIT_CLI` to that executable or put it on the path. The generator copies the circuit source to a new directory. It omits the final Noir compiler pin in the copy. The benchmark uses `--skip-brillig-constraints-check` for the P-384 dependencies. Account for that skipped compiler check in any production review. [ProveKit v1.0.3](https://github.com/worldfnd/ProveKit/tree/v1.0.3)

From this directory, choose a new output directory for each profile. The default evidence is the repository's signed Nitro fixture.

```sh
export RAYON_NUM_THREADS=6
./bench.sh /tmp/pq-generic generic
./bench.sh /tmp/pq-leaf-feed leaf-feed /path/to/evidence.json 3
```

Use a repetition count of `0` to prepare the keys only. The harness compares all seven public fields with the Go-derived statement. It verifies each written proof. It also checks that the verifier rejects a changed field. The Go witness builder processes historical evidence for this benchmark. A live consumer must supply its expected policy, challenge and freshness bounds.

### Keep the prover ready

Build the local worker once. Start one process per proving key. It reads a line of JSON for each request. Wait for `ready` before sending the witness path and a new output path.

```sh
cargo +nightly-2026-03-04 build --locked --release --bin prove-worker
./target/release/prove-worker /tmp/pq-generic/observation.pkp
```

```json
{"witness":"/tmp/pq-generic/observation.toml","output":"/tmp/new-observation.np"}
```

The small Graviton runs used `RUSTFLAGS="-C target-cpu=neoverse-v2"` at build time. Set `RAYON_NUM_THREADS` to the available prover cores and bind the process to those cores.

The worker reads the compressed key once. While idle it clones an in-memory template for the next proof. It reports the clone time as `refill_ms`. After proving, it publishes the file and returns `ok` and `online_ms`. It preserves existing files and can accept a new request after a file error. Send new evidence through `go run ./cmd/nitro-proof witness-obs` in `packages/circuits` to get each new TOML witness. Keep the worker on local trusted stdio.

To verify a binary proof with a trusted key and an independently derived statement, run `verify-proof TRUSTED_KEY.pkv PROOF.np EXPECTED.txt`. Build it with the same Cargo command and `--bin verify-proof`.

For certificate links, use the generic generator's `circuits/chain` package in the same `provekit-cli prepare` command. Use `witness-chain-link --link-index N` to create each link witness. The four archived links each produced a proof that passed native verification.

## Browser verification

Build the WebAssembly verifier in a new directory. The script checks out the exact ProveKit v1.0.3 commit. It checks the hash of the Spongefish crate. It applies the two included patches and builds the Web Worker bindings. Install the nightly Rust source and target, and use `wasm-bindgen-cli` 0.2.113.

```sh
rustup component add rust-src --toolchain nightly-2026-03-04
rustup target add wasm32-unknown-unknown --toolchain nightly-2026-03-04
./build-browser.sh /tmp/pq-browser
cargo +nightly-2026-03-04 run --locked --release --bin browser-proof -- \
  /tmp/pq-generic/observation.np /tmp/observation.json
```

Serve the resulting `pkg` directory over HTTPS or localhost. Enable cross-origin isolation with `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`. Use these calls inside a module Web Worker. Supply the key digest and the expected fields from the consumer's trusted configuration and expected observation. The seven observation fields encode two limbs for each of the policy, result and leaf-binding hashes, then the signed timestamp.

```js
import init, { initThreadPool, Verifier } from "./pkg/provekit_wasm.js";
import { prepareVerifier } from "./pkg/verify.mjs";

await init();
await initThreadPool(2);
const verifier = await prepareVerifier(Verifier, verificationKeyBytes, trustedSha256);
try {
  verifier.verify(proofJsonBytes, sevenExpectedBigInts);
} finally {
  verifier.free();
}
```

Retain the verifier across requests when the key stays the same. The transcript patch encodes two counters as eight big-endian bytes on native and WASM targets. Unmodified WASM32 rejected valid native 64-bit proofs. The preparation patch checks the R1CS hash and computes matrix transposes once per trusted key. Each proof still goes through the sumcheck and WHIR verifier. The browser helper checks the expected fields and passes the same proof bytes to WASM. The exported `testVerifier` in `browser/smoke.mjs` checks a wrong key pin, wrong expected fields, changed proof fields and a changed transcript. It verifies the original proof again after these checks.

## Ethereum and post-quantum security

The generic sample used 764,761 bytes as a binary native proof. The NanoFetch ABI arguments used 765,056 bytes. Their Ethereum calldata floor is **30,509,870 gas**. The leaf-and-feed sample used 740,971 proof bytes and **29,564,350 gas** for its ABI arguments. Both exceed the 16,777,216 per-transaction limit. These figures include the 21,000 base charge and omit the function selector. No transaction was submitted. [EIP-7623](https://eips.ethereum.org/EIPS/eip-7623) · [EIP-7825](https://eips.ethereum.org/EIPS/eip-7825)

Increasing the WHIR starting log inverse rate reduced the transmitted proof. In three local six-thread trials of the same leaf-and-feed witness, the stock rate 2 took 26.05 s. Rate 3 took 33.23 s and produced 601,098 bytes. Rate 4 took 67.03 s and produced 511,229 bytes. Those last two ABI payloads still required 23,937,730 and 20,385,980 gas respectively. Each proof verified with its own key. These single samples retain the stock security target and illustrate the size tradeoff. To repeat a trial, run `rekey rate3 STOCK.pkp STOCK.pkv RATE3.pkp RATE3.pkv`, then point the benchmark at that pair. Use `rate4` or `blake3` for the other trials.

This release serves the native proof to browsers. It does not include a Solidity verifier. ProveKit also describes a Groth16 wrapper. In that design the contract relies on pairing security. A cheap Ethereum verifier with post-quantum soundness remains an open requirement. Nitro still signs with ES384. These measurements cover the proof layer. [ProveKit](https://github.com/worldfnd/ProveKit/tree/v1.0.3) · [Backend review](../../../docs/proving-backend-review.md)


## Other backend work

Among the listed Noir options, ProveKit provides a hash-based Spartan/WHIR proof. The listed UltraHonk, Sunspot Groth16 and curve-based Nova/HyperNova configurations use elliptic curves. Running an MPC prover or changing the verifier language preserves the underlying proof assumptions. [ProveKit](https://github.com/worldfnd/ProveKit/tree/v1.0.3) · [coSNARKs](https://github.com/TaceoLabs/co-snarks) · [Sonobe](https://github.com/privacy-scaling-explorations/sonobe) · [Sunspot](https://github.com/reilabs/sunspot)

Aztec's Zac Williamson identifies hash-based, lattice-based and hybrid candidates. Aztec targets full PQ security by the end of 2027. Its published roadmap leaves the backend choice open. [Proving-system candidates](https://aztec.network/blog/post-quantum-aztec) · [December roadmap update](https://aztec.network/blog/accelerating-post-quantum-aztec)

For Ethereum execution, OpenVM 2.0 reports 3.9 s average and 6.3 s p99 across 7,200 blocks on **16 RTX 5090 GPUs**. This benchmark covers execution payloads. Ethereum consensus signature aggregation is a separate proving job. A hash-based proof can target PQ assumptions. An outer pairing-based proof changes what the final verifier trusts. [OpenVM benchmark](https://blog.openvm.dev/2.0-production) · [Ethereum Foundation proving targets](https://blog.ethereum.org/en/2025/07/10/realtime-proving)

For consensus research, leanVM reports 0.949 s to aggregate 1,400 leanXMSS signatures on an M4 Max CPU. The resulting proof used 247.6 KiB and took 6.275 ms to verify. The project states a target of 64-bit soundness in the quantum random oracle model. Those numbers describe signature aggregation under its test parameters. NanoFetch checks an AWS P-384 signature and a CBOR document. [leanVM benchmarks and security targets](https://github.com/leanEthereum/leanVM)
