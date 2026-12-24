# NanoFetch V1

[![ETHGlobal Finalist](https://img.shields.io/badge/ETHGlobal-Finalist-7C3AED?style=flat-square)](https://ethglobal.com/showcase/nanofetch-oex9o)

NanoFetch turns a public HTTPS response into a signed Solidity ABI value. A policy defines the request, the data to extract and the checks to run. Applications can verify the same observation in a browser, on the EVM or on Solana.

[Specification](docs/README.md) · [HTTP API](docs/api.md) · [Example policy](docs/examples/policy.json) · [Implementation tracker](https://github.com/0xjimmy/nanofetch/issues/27) · [Website](https://nanofetch.dev)

**Branch status.** The `v1` branch contains the V1 specification and implementation plan. The running service still uses the beta on `main`. Target implementation pull requests at `v1` until the [release tests](docs/implementation.md#release-tests) pass.

## One proof per session

1. A Nitro enclave creates a BLS12-381 key in memory. Nitro attests to the key commitment and issuance time.
2. A separate prover produces one Groth16 proof for the session. The gateway verifies and stores it. The default session lasts 24 hours.
3. The enclave fetches each new observation over TLS, encodes the result and checks the policy guards. It signs the payload digest and times under the session and feed IDs.
4. The consumer verifies registration once and checks the signature and freshness of every observation. A new policy can reuse the same session.

Anyone can submit the same registration proof to each supported chain. Each registry stores the issuance and expiry times under the public key hash. The enclave keeps the private key until retirement or expiry.

## Read a price

The [example policy](docs/examples/policy.json) extracts a trade price and timestamp. It converts the exact price `"4.00000100"` to `uint128(400000100)` at eight decimal places.

Send the full policy or its stored hash to `POST /api/observe`. Set `observedAfterMs` to an exclusive cutoff in Unix milliseconds.

```json
{
  "policyHash": "0xbfb605d5a51f2aec56e095cd9e8e00a65c55d19d4b97f8a8c7c13ccd3e9ae01b",
  "observedAfterMs": 1800000000250
}
```

The [sample observation](docs/examples/observation.json) ends at `1800000000400`, so it passes the cutoff. The trade itself is 400 ms old. The policy checks the trade time with [DSL guards](docs/policy.md#source-freshness). A recent fetch alone cannot establish that a price is current.

The response contains `payload`, `keyHash`, `startedAtMs`, `observedAtMs` and `signature`. Resolve the key and proof with `GET /api/sessions/{keyHash}`. The SDK verifies registration locally by default. A caller can opt in to a trusted registry.

The [sample session](docs/examples/registration.json) deliberately omits a registration proof. Use the example to check encoding and the signature. A verifier must reject the incomplete session.

## Verification and trust

- Use `verifyLive` for current values and `verifyHistory` for archived observations. A historical result cannot update live state.
- Pin the expected deployment and policy independently. The proof binds a key to measured enclave code. The origin can still supply inaccurate data.
- Paid requests return signed observations. Public feeds expose tracked values and observation times only.

## Build V1

| Task | Reference |
| --- | --- |
| Trace a request from the gateway to the origin | [Architecture](docs/architecture.md) |
| Define an HTTPS request and encode its outputs | [Policy and DSL](docs/policy.md) |
| Check the registration proof and BLS receipt | [Protocol](docs/protocol.md) |
| Plan billing, caching, renewal and recovery | [Gateway and fleet](docs/gateway.md) |
| Find package boundaries and acceptance tests | [Implementation plan](docs/implementation.md) |
| Review measured proving times, chain costs and open experiments | [Research](docs/research/README.md) |
