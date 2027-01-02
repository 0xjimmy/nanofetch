# NanoFetch SDK

Use `@nanofetch/sdk` in modern browsers or Node.js 24. The SDK uses ES modules, Fetch and Web Crypto.
It uses `viem` for EVM types and Solidity ABI encoding and decoding.
It does not depend on Cloudflare, Preact, or Hono.

The SDK exports the `Address`, `Hash`, `Hex`, and `AbiParameter` types from `viem`.
Use `toViemAbiParameter(policy.program.outputs)` to get the tuple parameter for the result.

**A payment can settle before verification fails.** Configure trust before you buy a signed result.
Public feed values have no signature. The SDK uses Noble Curves for BLS12-381 and Groth16.
No WASM module, network request, or proving key is necessary for local verification.

## Verify signed data

Obtain the signed manifest and compact verification key from your release distributor.
Verify the detached signature and authority independently. Authenticate the manifest digest and the expected policy hash.
Never read trust settings from an observation response.

In this example, your application supplies `trusted-release.ts`. It exports the unsigned manifest body as `manifest`,
the expected `policyHash`, and `pins` with these fields.

| Field | Value |
| --- | --- |
| `releaseAuthority` | The expected authority identifier |
| `manifestDigest` | SHA-256 of the canonical JSON body without the detached signature |
| `compactKey` | The complete 1,440-byte verification key |

Use lowercase hex with a `0x` prefix for binary fields.
The SDK checks the manifest digest, deployment ID, suite, key digest, and key points before use.
A missing trust context cannot verify signed data.

```ts
import { GNARK, HYBRID, createNanoFetchClient, createPolicyVerifier, createVerifierTrust } from "@nanofetch/sdk";
import { manifest, pins, policyHash } from "./trusted-release";

const trust = createVerifierTrust(manifest, pins, { proofScheme: GNARK });
const verification = { sigSuite: HYBRID, proofScheme: GNARK } as const;
const api = createNanoFetchClient({ baseUrl: "https://gateway.example", trust, verification });
const policy = await api.getPolicy(policyHash);
const verifier = await createPolicyVerifier(policy, trust);
const observedAfterMs = Date.now() - 10_000;
const result = await api.observe({ policyHash, observedAfterMs });
const session = await trust.resolveSession(result.keyHash, api.getSession);
const check = verifier.verifyLive(result, session, { observedAfterMs }, verification);
if (!check.ok) throw new Error(check.error);
console.log(check.values);
```

Use `HYBRID` for both signatures. Select `BLS` or `ML_DSA` to check only that signature.
The SDK checks the complete key commitment for every selection. It rejects missing, empty, duplicate or unpinned selections.
For direct registration checks, pass `trust.verifyRegistration(session, GNARK)` or set the proof scheme on the trust context.

The client already checks each paid response. The example repeats the live check to decode the values at use time.
For historical data, pass the archived trust context as `historyTrust` to the client.
Use `verifyHistory(result, session, verification)` with a verifier for that context. Supply authenticated historical intervals and current revocation cutoffs.
Replace the context when trust changes. Do not use historical values for live updates.

Each context caches up to 128 verified sessions. It checks the key hash, signature, and time limits on each receipt.
To use an on-chain registry, supply a `TrustedRegistry` as the third argument to `createVerifierTrust`.
The adapter must check the pinned chain, deployment, registry, code, and confirmation policy.
On Solana, also check the account address, owner, and data length.
Return an entry with both session times and a synchronous `isConfirmed()` that tracks confirmation loss.
A confirmed conflict stops verification. Missing or unconfirmed entries and lookup failures require a local proof.
A new context starts with an empty cache.

## Verify the January 2 history snapshot

This snapshot covers the NanoFetch release from January 1, 2027 at 11:31:47.094 UTC up to January 2 at 02:56:01 UTC.
The end time is exclusive. Later receipts need a newer signed snapshot.

The [Node.js example](../../scripts/history-snapshot.ts) pins the release authority and the manifest digest independently of the gateway.
It checks the [manifest](https://nanofetch.dev/trust/history/20270102T025601Z/manifest.json),
the [detached signature](https://nanofetch.dev/trust/history/20270102T025601Z/manifest.sig)
and the [public verification key](https://nanofetch.dev/trust/history/20270102T025601Z/compact.key).
Check for later revocations and apply their effective cutoffs before you use the results.

From the repository root, use this example with your expected policy hash and API key.

```ts
import { createNanoFetchClient, GNARK, HYBRID } from "@nanofetch/sdk";
import { loadHistorySnapshot } from "./scripts/history-snapshot.ts";
import { policyHash } from "./trusted-release.ts";

const { historyTrust, from, to } = await loadHistorySnapshot();
const client = createNanoFetchClient({
  baseUrl: "https://nanofetch.dev", apiKey: process.env.NANOFETCH_API_KEY,
  historyTrust, verification: { proofScheme: GNARK, sigSuite: HYBRID },
});
const page = await client.getHistory({ policyHash, from, to });
```

## Submit a session

Call `submitRegistration(trust, session, publisher)` once for each target.
Your `Publisher` reads the confirmed registry entry, signs locally, and broadcasts the signed bytes.
Return `undefined` from `read` only if the entry is absent. Throw on a failed read.
The helper skips matching times and rejects conflicts. A submitted transaction still needs confirmation.

Use `registryAbi` with viem. For Solana, supply the payer address in the target.
Include all accounts, budget instructions, and signatures before returning the bytes from `sign`.
The helper rejects signed Solana packets over 1,232 bytes before broadcast.
For the price example, use `encodePriceUpdate(result, session)` on the EVM or `solanaPriceInstruction` on Solana.
Call `checkTransaction("solana", signedBytes)` before sending a consumer transaction.
Your application controls the payload source, uploads, and account cleanup.

## Read public data

Set `baseUrl` to your gateway origin.

```ts
import { createNanoFetchClient } from "@nanofetch/sdk";

const baseUrl = "https://gateway.example";
const client = createNanoFetchClient({ baseUrl });
const access = await client.getAccess();
const [feed] = await client.getFeeds();
if (feed) {
	const { payload, observedAtMs } = await client.getFeedLatest(feed.policyHash);
	console.log(payload, observedAtMs);
}
```

For a numeric feed, call `getFeedSeries(policyHash, { from, to, bucket })`.
Use Unix milliseconds for times and milliseconds for the bucket width.
The range includes the start and excludes the end. It can cover up to 30 days and 180 bucket widths.
Use `getFeedHistory` for the exact ABI payloads.

## Check a policy

Pass the original policy text or UTF-8 bytes to `parsePolicy` to detect duplicate keys and invalid number syntax.
Use `hashPolicy` to compute the policy hash. Supply the original response text to `evaluatePolicy(policy, text, observedAtMs)`.
The evaluator preserves exact numbers and returns the ABI `payload` and decoded `values`.
Evaluation cannot authenticate the origin or the observation time.

Use `parseResponse(text)` to keep each JSON number as a `ResponseNumber` with its original `source`.
Use `parseStrictJson(text)` for previews that need JavaScript numbers. Both parsers reject duplicate keys.

## Use an API key

Keep API keys on the server. Set either `apiKey` or `payment` on the client.
The client sends the key in `X-API-Key` on paid requests only.

```ts
import { createNanoFetchClient } from "@nanofetch/sdk";

const apiKey = process.env.NANOFETCH_API_KEY;
if (!apiKey) throw new Error("Set NANOFETCH_API_KEY.");
const client = createNanoFetchClient({ baseUrl: "https://gateway.example", apiKey, trust });
const [feed] = await client.getFeeds();
if (feed) {
	const purchase = client.prepareObservation({
		policyHash: feed.policyHash,
		observedAfterMs: Date.now() - 10_000,
	});
	// Save purchase.idempotencyKey and the input before you call purchase.execute().
}
```

## Connect an x402 or MPP wallet

Supply a `PaymentAdapter` for your wallet. In this example, your application supplies `wallet`.
Its `authorize` method must check the origin, request, price, recipient and expiry before it signs.
Its `recordReceipt` method must check settlement with the provider.

```ts
import {
	createNanoFetchClient, parseMppChallenge, parsePaymentReceipt, parseX402Challenge,
	type PaymentAdapter,
} from "@nanofetch/sdk";

function adapter(method: "x402" | "mpp"): PaymentAdapter {
	return {
		method,
		authorize(request) {
			const offer = method === "x402"
				? parseX402Challenge(request.challenge)
				: parseMppChallenge(request.challenge);
			return wallet.authorize(request, offer);
		},
		onReceipt(request) {
			return wallet.recordReceipt(request, parsePaymentReceipt(method, request.receipt));
		},
	};
}

const client = createNanoFetchClient({
	baseUrl: "https://gateway.example", trust,
	payment: adapter("x402"),
});
```

Use `adapter("mpp")` for MPP. Return the credential without the `Payment` prefix.
The client answers one matching HTTP 402 challenge. It passes the original header to each callback.

| Method | Challenge | Credential | Receipt |
| --- | --- | --- | --- |
| x402 | `Payment-Required` | `Payment-Signature` | `Payment-Response` |
| MPP | `WWW-Authenticate` with `Payment` | `Authorization` with `Payment` | `Payment-Receipt` |

Save `authorizationTerms(access, method, product)` with the purchase.
Compare it with the same selection from fresh `getAccess()` data before you sign.
Use `"observation"` or `"historyPage"` for the product. The parsers check the header format only.

## Retry a purchase

Use `prepareObservation(input)` or `prepareHistory(query)` before the first attempt.
Save the input and the returned `idempotencyKey` if the process can restart.
To restore a purchase, pass that key as the second argument to the same preparation method.

1. If the outcome is uncertain, check settlement with the payment provider.
2. If the provider confirms a retry is safe, call `execute()` on the same purchase.
   The client keeps the key, request and cutoff. The adapter can receive a new challenge.
3. Start a new purchase if the request, buyer, method or terms change.

Each direct call to `observe` or `getHistory` creates a new key. Each history page costs one purchase.
The client never retries a failed live result as history.
For gateway errors, read `NanoFetchError.status`, `.code` and `.message`. Status 0 means the client has no HTTP status.

## Build the package

Run `pnpm pack` in the SDK directory. This command builds the JavaScript and TypeScript declarations.
Install the tarball in the consuming project. The workspace uses TypeScript source directly.

Run `bun test/packed.mjs` from the SDK directory to test a clean installation in a temporary directory.
The script checks the declarations, runs Node, and builds a browser test page.
Serve the printed directory on loopback and open its index page to run the browser check.
