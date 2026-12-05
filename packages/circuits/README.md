# Nitro observation proofs

Request `"evidenceKind": "zk"` on `POST /observe` to get a native ProveKit Spartan/WHIR proof. The proof covers a hardware-signed Nitro observation. The hash-based proof system targets post-quantum soundness. The Nitro certificate chain and document still use P-384 signatures. [ProveKit v1.0.3](https://github.com/worldfnd/ProveKit/tree/v1.0.3)

## What a request proves

1. The enclave fetches the feed and signs the payload digest and caller challenge. The parent checks the raw evidence against the feed policy, expected HTTPS CA, Nitro measurements, challenge and clock.
2. The observation circuit verifies the leaf signature. Its seven public fields commit to the policy, result, leaf key and signed time. The parent uses a prepared circuit when the leaf, signed document layout and fixed feed bytes match. It uses the generic circuit in the same release for other supported documents. The result, challenge, signature and timestamps stay variable.
3. Each certificate proof verifies one issuer-to-child signature and connects two certificate states. The final link binds the leaf key and the chain validity interval. The first request can contain four link proofs. Preparation saves all four verified template links in the release. On a new host the parent can send these proofs to a caller with an empty cache. For a new certificate it proves and stores the missing link. It checks each reused proof against the current statement.
4. After verification, send `knownChainStates: [leafBindingHash]` with the next request. On a cache hit the parent returns one fresh observation proof. The CLI loads and verifies cached link proofs. The browser can reuse the result of a previous link verification. If the caller loses its cache, request the chain again.

The generic observation circuit accepts signed messages up to 4,591 bytes and canonical payloads up to 384 bytes. The chain circuit accepts DER certificates up to 1,024 bytes. The specialized circuit checks the fixed bytes of the chosen template. The release digest binds the selector and all three verification keys. [Observation circuit](observation/src/main.nr) · [Chain circuit](chain/src/main.nr) · [Profile generator](provekit/prepare.py)

## Prepare and test a release

Use Go 1.26 or later, Python 3.11 or later, jq, GNU coreutils and Rust nightly 2026-03-04. Build on Linux for the target CPU and libc. For c8g, build on arm64 Amazon Linux 2023 or a compatible system. Install the pinned preparation CLI. Supply an observation from the feed and leaf you want to optimize.

```sh
cargo +nightly-2026-03-04 install --locked --version '=1.0.3' provekit-cli
export NANOFETCH_PROOF_RELEASE="$PWD/packages/circuits/target/release"
packages/circuits/prepare.sh "$NANOFETCH_PROOF_RELEASE" packages/tee/verify/testdata/nitro-v2.json
(cd packages/circuits && go test -tags provekit -run TestServiceProof -count=1 -timeout 15m ./cmd/nitro-proof)
```

The example prepares keys for the archived test fixture. Use current signed evidence for a deployed leaf. Preparation uses ProveKit's embedded Noir compiler and the pinned Noir dependencies. It passes `--skip-brillig-constraints-check` for the P-384 library. An independent review of those constraints is still open. Keep the printed SHA-256 of `profile.json` in the consumer's trusted configuration. Preparation can produce different keys across runs.

The release contains proving keys, verification keys and the prepared certificate proofs. The host installer runs one resident worker, loads the specialized key at startup, and loads the other keys on first use. With an arm64 release, the deployment script defaults to c8g.2xlarge and one enclave vCPU. Set `NANOFETCH_MEASUREMENTS` to your independently approved arm64 measurements. For a verifier host with a different CPU, set `PROVEKIT_VERIFY_BIN` to its native `verify-proof` executable.

```sh
pnpm --dir packages/tee nitro test-zk
```

This command creates a temporary EC2 stage, checks the enclave measurements, tests full and cached HTTP responses, then removes the stage. To verify an existing response locally, use the release pin, measurements, policy, challenge and CA hash approved by the caller.

```sh
"$NANOFETCH_PROOF_RELEASE/nitro-proof" verify \
  --release "$NANOFETCH_PROOF_RELEASE" --release-sha256 "$TRUSTED_RELEASE_SHA256" \
  --policy "$POLICY" --measurements "$MEASUREMENTS" --ca-hash "$CA_HASH" \
  --challenge "$CHALLENGE" --save-chain-cache ./chain-cache < response.json
```

Use `--chain-cache-dir ./chain-cache` for a response with omitted link proofs. The CLI can also run `prove` on fresh raw evidence with the same trust inputs. Supply `--prover-socket` to use a resident worker.

## Verify in a browser

Build the browser bundle with `provekit/build-browser.sh /absolute/path/to/new-directory`. Install wasm-bindgen-cli 0.2.113 and the nightly `rust-src` component first. Serve the generated `pkg` directory over HTTPS. Use a module Web Worker with cross-origin isolation. Serve the release manifest and the three public `.pkv` files separately. The Go WASM module checks the signed evidence and derives expected fields. The Rust WASM module verifies the proofs. [Build script](provekit/build-browser.sh) · [Browser helper](provekit/browser/verify.mjs)

```js
import "./pkg/wasm_exec.js";
import init, { initThreadPool, Verifier } from "./pkg/provekit_wasm.js";
import { createObservationVerifier } from "./pkg/verify.mjs";

async function bytes(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Cannot load ${url}`);
  return new Uint8Array(await response.arrayBuffer());
}

const go = new Go();
const { instance } = await WebAssembly.instantiate(await bytes("./pkg/statement.wasm"), go.importObject);
void go.run(instance);
await init();
await initThreadPool(2);
const verifier = await createObservationVerifier(
  Verifier, await bytes("./release/profile.json"), trustedReleaseSha256,
  (name) => bytes(`./release/${name}.pkv`),
);
const { observation, leafBindingHash } = await verifier.verify(response, {
  policy, pcrs, caHash, challenge, maxAgeMs: 60_000,
});
```

Use the returned observation. Supply the policy object, three trusted hex PCRs, CA digest and the caller's challenge. Optional trust settings include `maxSkewMs`, `caActiveFromMs`, `caRetireAtMs` and `caDistrustFromMs`. Keep the verifier for later requests. Call `await verifier.free()` when you release it.

## Timing and on-chain limits

Earlier c8g.2xlarge worker tests measured a 5.94 s median for the specialized observation and 9.49 s for the generic observation across three samples each. These times exclude the HTTPS request, certificate proofs, verifier work and transfer. See the samples for CPU allocation, proof sizes and browser measurements. [Measurements](provekit/README.md) · [Worker samples](provekit/worker-results.csv)

The release provides a native verifier and a browser verifier. Direct Ethereum settlement remains open. Even the smaller binary encoding of the measured specialized proof needed about 29.6 million gas for calldata alone. The service returns base64-encoded ProveKit JSON so the browser can consume it directly. The CLI's optional ABI export only encodes arguments. This release has no EVM verifier for them. [Calldata measurements](provekit/README.md#ethereum-and-post-quantum-security)
