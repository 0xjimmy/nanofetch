# Fixed price policies

Each file in [feeds](feeds/) identifies one exchange, market, pair, and price type. It contains the complete HTTPS request and the rules for reading the price. The Go enclave can use the file directly.

| Market | Pair or instrument | Prices |
| --- | --- | --- |
| Binance USDⓈ-M Futures | BTCUSDT | Mark, index, last, bid, ask |
| Binance Spot | BTCUSDT | Last, bid, ask |
| Lighter perpetuals | BTC, market ID 1 | Mark, index, last, bid, ask |
| Hyperliquid perpetuals | BTC | Mark, oracle, last, bid, ask |

Each example uses eight decimal places. Event-time policies include the source timestamp and allow a source age of 60 seconds. Fetch-time policies record when the enclave read the response. Hyperliquid last uses the first trade in the recent-trades response. Its book policies use the first level on the selected side. Compare the returned symbol to the expected symbol when a policy includes that field.

## Commands

Run these commands from the repository root.

```sh
pnpm policies:verify
pnpm policies:verify packages/policies/feeds/binance-futures-btcusdt-mark.json
pnpm policies:generate draft.json > my-policy.json
pnpm policies:ca latest > roots.pem
pnpm policies:ca 2026-12-03 > dated-roots.pem
```

- **Generate** reads a complete policy or a draft with the `feedId` field omitted. It derives the ID from the name, checks the [schema](feed-policy.schema.json), and prints the policy. To add a price, copy an example, change its name, request, and extraction fields, then generate to a separate file.
- **Verify** checks one file or all examples offline. It checks the structure, fixed request, and ID, then prints the name and hash of the canonical policy. The Go tests exercise extraction against sample responses.
- **CA** fetches a dated bundle and checksum from [curl.se](https://curl.se/docs/caextract.html). It checks SHA-256 and parses each certificate before it writes the original PEM bytes to stdout. Stderr contains the date and digest. The consumer selects which digest to trust.

The scripts keep no cache. Changing the request or extraction rule changes the policy hash. A new CA bundle has its own digest and can use the same policy file.

The request can set `tlsGroup` to `X25519MLKEM768` to require that TLS 1.3 key exchange. The enclave owns the HTTP framing, Host, User-Agent and Accept-Encoding headers. Each stored field name must be unique within its output object. [Go request and evidence format](../tee/README.md)
