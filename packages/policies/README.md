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

Run these commands from the repository root. Generate and verify use the [Go policy command](../tee/policy/main.go), which calls the same validator and request builder as the enclave.

```sh
pnpm --dir packages/policies verify
pnpm --dir packages/policies verify - < my-policy.json
pnpm --silent --dir packages/policies generate < draft.json > my-policy.json
pnpm --silent --dir packages/policies ca latest > roots.pem
pnpm nf variant sync --fix
```

To manage feeds live on a hosted deployment without editing Git or rebuilding EC2, use the `/admin` panel (see [Variant Customization Guide](../../docs/variant-customization.md)).

- **Generate** reads a draft, sets `feedId` from the policy name, and prints the validated policy. To add a price, copy an example and edit the name, request, and extraction rules. Write the generated policy to a separate file.
- **Verify** checks all example policies offline. Use `verify -` to check one from standard input. The command prints each name and policy hash. The Go tests also check extraction against sample responses.
- **CA** fetches a dated bundle and checksum from [curl.se](https://curl.se/docs/caextract.html). It checks SHA-256 and parses each certificate before it writes the original PEM bytes to stdout. Stderr contains the date and digest. The consumer selects which digest to trust.

## Policy format

A policy is a JSON object with `version`, `name`, `feedId`, `request`, `output`, and `time`. The request fixes the method, HTTPS URL, and any headers or JSON body. It can require the `X25519MLKEM768` TLS 1.3 key exchange. The enclave sets the HTTP framing, Host, User-Agent, and Accept-Encoding headers.

Each `output` entry names a field, gives its type, and selects its value. For example, `dec($.markPrice, 8)` reads `markPrice` and converts it to an exact integer at scale 8. Use `extract` to name a value that more than one expression needs. An `event` time policy selects a source time. A `fetch` time policy uses only the time from Nitro.

Changing the request, extraction rules, or output changes the policy hash. A new CA bundle has a separate digest and can use the same policy. [Go request and evidence format](../tee/README.md)
