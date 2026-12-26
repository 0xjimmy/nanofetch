# HTTPS policy, extraction language and ABI

[Architecture](architecture.md) · [Identifiers](protocol.md#identifiers) · [Example policy](examples/policy.json)

A policy fixes one public HTTPS request and the program that converts its response to one Solidity struct.
A domain-specific language (DSL) selects and transforms fields.
The Solidity application binary interface (ABI) defines the bytes for every consumer, including Solana.
The consumer can derive the expected request bytes, schema and policy hash before collection.

## Price example

The [sample response](examples/observation.json) contains one record.

```json
[{"price":"4.00000100","time":1800000000000}]
```

| Step | Expression or type | Expected result |
| --- | --- | --- |
| Select | `trade = select_one($)` | The only record |
| Convert | `tradeTime = uint64(trade.time)` | `1800000000000` |
| Scale | `uint128(decimal(trade.price) * 10**8)` | `400000100` |
| Encode | `(uint128,uint64)` | Two 32-byte words, price first |
| Read the Nitro clock | `observedAtMs` | `1800000000400` |
| Check the [guards](#source-freshness) | Trade age at observation | 400 ms, accepted |

The origin reports the trade time. The [receipt](protocol.md#receipt-encoding) records when the enclave finished encoding the response.

## PolicyV1

```text
PolicyV1 = {
	version: 1,
	transport: {
		method: "GET" | "POST", url: string,
		headers?: [{k: string, v: string}], body?: string,
		pqHybridTls: bool, maxHeaderBytes: u32, maxBodyBytes: u32, timeoutMs: u32
	},
	program: {
		dslVersion: 1, bindings: {identifier -> expression},
		requires: [expression],
		outputs: [{name: identifier, type: AbiType, expr: expression}]
	},
	time: {maxRequestDurationMs: u32}
}
AbiType = "uintN" | "intN" | "bool" | "address" | "bytes32" | "bytes" | "string"
        | {array: AbiType, length?: positiveInteger}
        | {tuple: [{name: identifier, type: AbiType}]}
```

- Require all fields except those marked `?`. Each expression is a string.
  Use unique names and nonempty output and tuple lists. Identifiers match ASCII `[A-Za-z_][A-Za-z0-9_]{0,63}`.
- Write each Solidity ABI type literally, for example `bytes`, `uint128`, or `int32`.
  Replace `N` with a multiple of eight from 8 through 256. Omit `length` for a dynamic array.
- Resolve parameters and client defaults before submission. Exclude credentials, profile IDs, measurements,
  CA files, billing and caller freshness. Reject templates and server substitutions.
- Reject unknown fields, null policy values, invalid UTF-8, trailing input and duplicate keys at every depth.
  Compare keys after decoding escapes, before inserting them into a map.
- Use exact, nonnegative JSON integers up to `2^53-1` in the policy. Reject exponent and fraction syntax.
  Use strings for decimal values and large constants. Preserve array order and Unicode text.
- Canonicalize the validated policy with [RFC 8785 JCS](https://www.rfc-editor.org/rfc/rfc8785.html).
  Omit `headers` if empty. Reject an explicit empty header list.

| Limit | Client default | Maximum |
| --- | ---: | ---: |
| Policy, POST body and ABI payload, each | 65,536 bytes | 65,536 bytes |
| HTTP headers and framing | 16,384 bytes | 16,384 bytes |
| Decoded response body | 1,048,576 bytes | 1,048,576 bytes |
| TLS and HTTP timeout | 10,000 ms | 30,000 ms |
| Start to end of observation | 10,000 ms | 30,000 ms |
| JSON and expression depth, each | 32 | 32 |
| Program steps | 16,384 | 16,384 |
| Bytes processed in [array operation bodies](#bounded-array-operations), cumulative | 1,048,576 bytes | 1,048,576 bytes |

The 65,536-byte ABI limit applies to the complete encoded payload on every platform.
A valid payload can exceed a chain's transaction limit. See [Solana payload transport](protocol.md#solana-payload-transport).

Require positive sizes and durations. The only policy time field is `time.maxRequestDurationMs`.
Require `timeoutMs <= maxRequestDurationMs`. Operators can lower any limit. They cannot raise a limit or rewrite the policy.

### Execution limits

- Check the policy and current admission rules on every request, including a lookup from the policy cache.
- At dispatch, use the lowest applicable protocol, policy and operator limit for each resource.
  Derive `p.programLimits` for that attempt only. Keep it out of the stored policy.
- A running collection keeps its original limits. A new attempt uses the limits in effect at its own dispatch.
- A [cached observation](gateway.md#select-work) requires no execution. A change to the execution limits alone does not invalidate it.

## HTTPS request

`validatePolicyAndBundle` checks the policy digest and the SHA-256 digest of the supplied PEM bytes.
It parses only the approved roots, derives the schema and serializes the request once.
It computes `specId` using those exact bytes. The enclave sends that same buffer.

- Use HTTPS, a lower-case ASCII DNS name, implicit port 443 and an explicit absolute path.
  Preserve query order and escaped bytes. Reject user information, fragments, backslashes, dot segments,
  controls, spaces and invalid percent escapes. Reject targets that need normalization.
- Apply the [destination checks](gateway.md#admission) on every connection.
  Use the same name for DNS, TLS SNI, certificate verification and `Host`.
- Require a fresh TLS 1.3 handshake and HTTP/1.1. Before writing, verify the hostname, chain, server usage,
  approved root and certificate validity at the trusted start time.
- Disable early data, tickets, resumption and redirects. If `pqHybridTls` is true, require `X25519MLKEM768`.
  Reject a weaker negotiation. Check certificate coverage again at the signed end.

```text
serializeOnce(t):
	lines = [t.method + " " + pathAndQuery(t.url) + " HTTP/1.1",
	         "Host: " + host(t.url), "Accept-Encoding: identity", "Connection: close"]
	for h in t.headers or []:
		require allowedHeader(h.k, h.v)
		lines.append(h.k + ": " + h.v)
	body = emptyBytes
	if t.method == "POST":
		require t.body present
		body = JCS(parseStrictJSONWithSafeIntegerNumbers(t.body))
		require UTF8(t.body) == body
		lines.append("Content-Type: application/json")
		lines.append("Content-Length: " + decimal(byteLength(body)))
	else:
		require t.method == "GET" and t.body absent
	return ASCII(join(lines, "\r\n") + "\r\n\r\n") || body
```

Custom header names must be unique lower-case HTTP tokens in increasing ASCII order.
Require nonempty printable ASCII values without outer whitespace. Reject credentials, cookies, proxy fields,
hop-by-hop fields, framing fields and any header generated above. Disable implicit headers.

```text
fetchAndEncode(p, start):
	tls = authenticateFreshTLS(p.host, p.roots, start, p.transport)
	tls.writeAll(p.wire)
	body = readBoundedHTTP200(tls, p.transport)
	values, env = evaluateOutputs(p.program, strictResponseJSON(body), p.programLimits)
	payload = encodeOneStruct(p.schema, values)
	return payload, env, tls.peerPath
```

Complete a partial write using only the remaining bytes or abort. Accept one HTTP/1.1 200 response with identity encoding.
Require one decimal Content-Length or a single chunked transfer coding. Reject both together, duplicates, other codings,
invalid chunks, trailers, folded lines, missing terminators, truncation and excess bytes.
Charge chunk framing to the header limit. Enforce the body limit on decoded bytes.

## Extraction language

The root `$` is the parsed JSON response. Validate the entire response, including unused fields.
Reject duplicate keys, invalid Unicode, malformed numbers and trailing input.
Preserve the original text of each [JSON number](https://www.rfc-editor.org/rfc/rfc8259.html#section-6), including fractions and scientific notation.
Apply numeric range and precision checks only when the program uses a value as a number.
The [policy document](#policyv1) and POST body retain their integer restrictions.

The program cannot issue requests, mutate data, recurse, run regexes or loop without a bound.

```text
expr    = literal | "$" | identifier | expr "." identifier | expr "[" expr "]"
        | function "(" arguments ")" | collection | "(" expr ")" | unary expr | expr binary expr
collection = ("map" | "filter" | "find_index") "(" expr "," identifier "=>" expr ")"
           | "fold" "(" expr "," expr "," "(" identifier "," identifier ")" "=>" expr ")"
unary   = "!" | "-"
binary  = "**" | "*" | "/" | "%" | "+" | "-" | "==" | "!=" | "<" | "<=" | ">" | ">=" | "&&" | "||"
literal = JSON string | unsigned integer | true | false
```

- Parse once. Check names, types where known, arities and dependencies in all branches.
  Reject cycles, shadowing, undefined names and bindings named `true` or `false`.
- Bind field selection, [array indexing](#computed-array-indexes) and calls first, then unary, power, product, sum,
  ordering, equality, AND and OR. Group powers to the right. Group other binary operations to the left.
  Evaluate operands left to right. Short-circuit AND and OR.
- Reject missing fields, invalid indices and null operands. Require Boolean guards.
- Compare only scalars. For numbers, use the [integer](#arithmetic-and-casts) and [exact decimal](#exact-decimals) rules.
  For other scalars, allow only `==` and `!=` between values of the same type. Compare strings by exact UTF-8 bytes.
  Reject a comparison between a string and a number. Use `decimal(x)` to convert a numeric string first.
- Charge one step per evaluated expression node, including references and calls.
  Charge one more per collection element visited, including output conversion.
  Count the field test in `find_one` as part of its visit.
  Skipped branches cost zero. Count each repeated visit.
- For `median`, charge one visit per input and one step per key comparison in stable insertion sort.
  Scan left until a key is less than or equal to the inserted key or the start is reached.
  Do not charge a comparison at the start boundary. An implementation can compute this cost separately.
- Share the step and byte budgets across bindings, guards and outputs. Abort before exceeding either effective limit.
  Limit each intermediate string and byte sequence to 65,536 bytes.

```text
evaluateOutputs(program, root, limits):
	env = bindRoot(root, newBudget(limits))
	for name in dependencyOrder(program.bindings, tieBreak=ASCII):
		env[name] = eval(program.bindings[name], env)
	values = [convertExactly(eval(o.expr, env), o.type) for o in program.outputs]
	return values, env

checkGuards(program, env, end):
	env.bindReadOnly("observedAtMs", uint64(end))
	for guard in program.requires:
		require eval(guard, env) is true
```

### Source freshness

Use `program.requires` to check timestamps from the origin. The [price policy](examples/policy.json) accepts a trade
up to 30 seconds old or one second ahead of the enclave clock. Both boundaries are inclusive.

```json
[
  "tradeTime > 0",
  "tradeTime <= observedAtMs + 1000",
  "observedAtMs <= tradeTime + 30000"
]
```

- Only guards can read the built-in `observedAtMs`. Its value is the [second Nitro timestamp](protocol.md#enclave-time) in Unix milliseconds.
  Reject bindings or parameters that shadow it. A field such as `$.observedAtMs` is ordinary response data.
- Encode the outputs first. After the second reading, evaluate all guards in order with the original bindings and remaining budget.
  Use that same timestamp in the receipt. On a false guard, error or budget overrun, discard the payload without signing.
- A policy can check several timestamps or none. Use `requires: []` for no guards.
  The policy can omit any source timestamp from its outputs. No output name has special time semantics.
- Guards run once at collection. The [request cutoff](api.md#request-an-observation) applies to the signed observation time.
  To enforce a source age limit at use, include the timestamp in the ABI payload and check it against the consumer clock.

### Bounded array operations

Use `filter` to select rows, `map` to transform them and `fold` to combine them.
Use `find_index` to locate a unique match. Each operation takes an array.
Evaluate the array expression once. Visit elements in index order, including duplicates.

| Call | Result | Empty input |
| --- | --- | --- |
| `map(a, x => expr)` | One result per element in the same order. Preserve nested arrays. | `[]` |
| `filter(a, x => test)` | Keep the original element when the test returns `true`. Reject a non-Boolean test. | `[]` |
| `fold(a, initial, (acc, x) => expr)` | Start with `initial`. Replace `acc` with each result. Return the final value. | `initial` |
| `find_index(a, x => test)` | Return the zero-based position of the only match as `uint256`. | Reject |

- The expression after `=>` is the body. Allow it only in the positions shown above.
  Validate it even for an empty array. Run it once per visited element. No body runs for an empty array.
- Choose local parameter names for each body. In the table, `x` is the current element and `acc` is the previous accumulator.
  The body can also read `$`, policy bindings and outer parameters. Reject duplicate names, shadowing and cycles.
  Include body references when ordering bindings. Keep all inputs immutable.
- Require a Boolean result for each `find_index` test. Continue after the first match to check uniqueness.
  Reject a second match immediately. Reject zero matches at the end of the scan.
- Evaluate the `fold` initial value once after the array, even when empty.
  Each result must keep the accumulator's type, including integer width and sign.
  Apply [checked arithmetic](#arithmetic-and-casts) and [decimal reduction](#exact-decimals) at each step.
- Abort the observation on the first error. Never skip a failed element or sign a partial result.

**Example.** Compute the total value of valid trades in cents. The origin returns three rows.

```json
{"trades":[{"valid":true,"price":"1.25","size":2},{"valid":false},{"valid":true,"price":4e-1,"size":3}]}
```

This program needs no timestamp from the origin.

```json
{
  "dslVersion": 1,
  "bindings": {
    "accepted": "filter($.trades, trade => trade.valid)",
    "values": "map(accepted, trade => decimal(trade.price) * trade.size)",
    "total": "fold(values, decimal(0), (acc, value) => acc + value)"
  },
  "requires": ["total > 0"],
  "outputs": [
    {"name": "totalCents", "type": "uint128", "expr": "uint128(total * 100)"}
  ]
}
```

The filter removes the second row before the map reads prices. The two values are `2.50` and `1.20`.
The fold returns `3.70`. The ABI output is one word with value `370`.
If no row qualifies, the fold returns zero and the guard rejects the observation.

**Execution limits.** All calls, including nested calls, share the [program limits](#policyv1).

- Count the call node once. Count the array and initial value expressions as usual. Add one step per element visited.
  Count every evaluated body node on every visit. Parameter declarations and `=>` cost no steps.
  Count each body toward expression depth. Never reset the budget inside a call.
- Each visit can add at most one result slot. Check the budget before allocating slots.
  Refer to immutable values without copying entire subtrees. Count each repeated visit during ABI conversion.
- Within a body, charge each scalar operation for the byte lengths of its string and byte inputs and results.
  Count UTF-8 bytes. For `decimal` on a JSON number, count its original token length.
  Charge each execution once, even inside nested calls. Charge repeated work even if cached.
  Check the byte budget before allocating a result. Passing a reference alone costs no bytes.

### Computed array indexes

- In `a[i]`, evaluate `a` once, then `i` once. Require an array and an integer index.
  Allow literals, bindings and expressions such as `i + 1`. Never coerce strings, Booleans or decimals.
- Let `n` be the number of elements in `a`. Require `0 <= i < n` before converting the index to a machine integer.
  Return the element at that zero-based position. Reject invalid access without signing a receipt.
- Count both expressions, the index operation and one visit for the selected element.
  Charge each `find_index` visit and test against the same [budgets](#bounded-array-operations), including tests after the first match.

**Example.** The [Hyperliquid feed](../packages/policies/feeds/hyperliquid-perp-btc-mark.json) uses two arrays in the same order.
This sample places BTC second.

```json
[{"universe":[{"name":"ETH"},{"name":"BTC"}]},[{"markPx":"2500"},{"markPx":"64250.125"}]]
```

| Step | V1 expression | Result |
| --- | --- | --- |
| Bind `idx` | `find_index($[0].universe, asset => asset.name == "BTC")` | `1` |
| Bind `ctx` | `$[1][idx]` | `{"markPx":"64250.125"}` |
| Output `markPrice` | `uint128(decimal(ctx.markPx) * 10**8)` | `6425012500000` |

Check the index against the array being read. If the second array has only one element, this lookup fails.
An in-range index alone cannot establish that the origin kept both arrays in the same order.

### Arithmetic and casts

Use checked arithmetic. No operation wraps or saturates. Reject division by zero, overflow and out-of-range casts.

- Read nonnegative integer literals and JSON integers as `uint256`. Use `int256` for negative values.
  Unary minus on an unsigned magnitude produces a checked `int256`. Allow the minimum signed value.
- A cast such as `uint128(x)` or `int64(x)` sets the width and sign. For integer arithmetic use the larger
  operand width. Require the same sign category or an explicit cast. Compare integer values exactly.
  The exponent of `**` must be an unsigned integer from 0 through 255. Use the base type for the result. Define `0**0 = 1`.
- Integer division truncates toward zero. The remainder has the dividend's sign.
  Reject minimum signed integer divided by minus one. Check each integer operation at its declared width.

### Exact decimals

Use `decimal(x)` to start decimal arithmetic. It accepts a JSON number, an integer or a decimal string.
Require this conversion before using a fractional or exponent-form response number in arithmetic, comparisons or casts.
Never use binary floating point. For the [price example](#price-example), `"4.00000100"`, `4.000001` and `4000001e-6` all produce `400000100`.

- Match the entire decimal string against `-?[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?`. Reject whitespace.
  For both numbers and strings, apply the exponent and remove trailing fractional zeros.
  Reject inputs with more than 77 decimal places after this step.
  Compute the decimal position before allocating powers of ten. Reject out-of-range values without expanding large exponents.
- Represent a decimal as a sign, a numerator magnitude and a positive denominator. Represent zero as `0/1`.
  For `+`, `-`, `*` and `/` with a decimal, treat an integer `n` as the fraction `n/1`.
- Allow `==`, `!=`, `<`, `<=`, `>` and `>=` between two decimals or a decimal and an integer in either order.
  Compare the exact fractions. Use `n/1` for a signed or unsigned integer. Never round or truncate for comparison.
  For example, `decimal("1.25") > 1`, `1 == decimal("1.00")` and `decimal("-0.25") < 0` all return `true`.
- **Reduce before checking the bounds.** Compute each conversion and decimal operation exactly.
  Divide the numerator and denominator by their greatest common divisor.
  Reject the operation if either reduced magnitude exceeds `2^256 - 1`. Check before evaluating the next operation.
- Allow wider temporary values within one operation. Two 256-bit magnitudes can produce a 512-bit product.
  Adding two such products can require 513 bits. Implementations may cancel common factors first.
  They must accept every valid reduced result, even if an unreduced value exceeds 512 bits.
- A cast to integer truncates toward zero. Reject a negative input to an unsigned cast before truncation.
  `floor(x)` and `ceil(x)` return integral values of the same numeric type. Apply them before the cast.
- Scale with ordinary arithmetic. For example, `uint128(decimal("1.239") * 10**2)` returns `123`.
  With `ceil` around the product it returns `124`. For `-1.9`, truncation and ceiling give `-1`, and floor gives `-2`.
  To round a quotient, use a decimal operand before division. A cast cannot recover a discarded fraction.

### Other functions

| Function | Contract |
| --- | --- |
| `select_one(a)` | Return the only element of a one-element array. |
| `find_one(a, field == literal)` | Match a field of each element. Require exactly one match. Reject missing fields and nulls. |
| `min(a,b)`, `max(a,b)` | Compare integers of the same type. |
| `clamp(x,lo,hi)` | Require the same integer type. Bound the result to the inclusive interval. Reject inverted limits. |
| `median(a)` | Return the middle integer in sorted order. Require a nonempty odd-length integer list. |
| `trim(s)`, `lower(s)`, `upper(s)` | Use ASCII whitespace and ASCII case rules. |
| `slice(s,start,end)`, `split_at(s,delimiter,index)` | Use half-open byte offsets at UTF-8 boundaries. Split on a nonempty literal delimiter, retaining empty fields. Reject invalid indices. |
| `prefix_strip(s,p)`, `suffix_strip(s,p)`, `concat(a,b)` | Require the specified affix before removal. Concatenate strings in argument order. |
| `hex_to_bytes(s)` | Decode hexadecimal pairs without a prefix. |
| `parse_iso8601_ms(s)` | Accept UTC `YYYY-MM-DDTHH:mm:ss[.sss]Z` with valid Gregorian dates and seconds 00–59. Return Unix milliseconds. |

## Output and time

- Derive the canonical tuple signature from ordered types. Remove names and spaces. Use explicit widths,
  parentheses for tuples and `[]` or `[N]` for arrays. The policy digest also covers names and expressions.
- Require exact ABI widths and types. Check the final integer range. Require 20 bytes for an address and 32 for `bytes32`.
  Convert hex explicitly. Match fixed array lengths and tuple field names exactly. Emit fields in declaration order.
- Encode one struct argument with `abi.encode(result)` under the [Solidity ABI](https://docs.soliditylang.org/en/latest/abi-spec.html).
  Do not use `abi.encodePacked`. Consumers need the standard word padding and offsets.
  A dynamic struct starts with offset `0x20`. Reject noncanonical offsets, padding, lengths and trailing bytes.
  Re-encoding a decoded result must reproduce the original payload.
- The [signed interval](protocol.md#sign-an-observation) covers TLS, extraction and encoding.
  Check its duration for every policy, including policies with no source timestamp.
- A change to DSL semantics requires a new language version and a reviewed collector image.
