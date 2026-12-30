# NanoFetch SDK

Use `@nanofetch/sdk` in modern browsers or Node.js 24. The SDK uses ES modules, Fetch and Web Crypto.
It uses `viem` for EVM types and Solidity ABI encoding and decoding.
It does not depend on Cloudflare, Preact, or Hono.

The SDK exports the `Address`, `Hash`, `Hex`, and `AbiParameter` types from `viem`.
Use `toViemAbiParameter(policy.program.outputs)` to get the tuple parameter for the result.

**A payment can settle before verification fails.** The SDK cannot yet verify BLS12-381 signatures or Groth16 registration proofs.
It rejects every signed observation and every history page that contains signed results.
After time and payload checks, a missing proof gives `MISSING_REGISTRATION_PROOF`.
A supplied proof gives `VERIFIER_UNAVAILABLE`. Public feed values have no signature.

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
const client = createNanoFetchClient({ baseUrl: "https://gateway.example", apiKey });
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
	baseUrl: "https://gateway.example",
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
