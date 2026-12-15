# NanoFetch v1 Policy, DSL (`nf-dsl-v1`) & Solidity ABI Specification

**Status:** Canonical Target Specification (`v1`)  
**Applies To:** `packages/policies`, `packages/tee/core`, `packages/contracts/{evm,svm}`

---

## 1. Design Rules

1. **Pure Solidity ABI Types Only:** Every output field is a standard Solidity ABI type (`uint8..uint256`, `int8..int256`, `bool`, `address`, `bytes32`, `bytes`, `string`, dynamic/fixed arrays, or nested tuples).
2. **Pure Integer & Bytes Math:** Zero IEEE-754 floats, zero scientific notation at runtime, zero `"int + decimals"` compound runtime types. Decimal API strings (e.g., `"95123.45"`) are parsed directly into scaled integers via `parse_scaled_uint(str, scale)` / `parse_scaled_int(str, scale)`.
3. **Orthogonal Policy vs. Identity:** A `PolicyV1` file contains **no** hardcoded `feedId`, no enclave PCRs, and no CA hash. It defines only the output schema, HTTP transport, bounded extraction program, and time rules—yielding `specId = sha256("nanofetch:spec:v1" || schemaHash || policyHash || requestHash)`.
4. **Total, Deterministic Evaluation (`nf-dsl-v1`):** Strictly non-Turing-complete, zero regex (prevents ReDoS), zero mutation, zero unbounded loops, hard cap of `MAX_STEPS = 16_384` and bounded string/byte lengths.

---

## 2. `PolicyV1` Schema

```ts
type SolType =
  | "uint8" | "uint16" | "uint32" | "uint64" | "uint128" | "uint256"
  | "int8"  | "int16"  | "int32"  | "int64"  | "int128"  | "int256"
  | "bool"  | "address" | "bytes32" | "bytes" | "string"
  | `${SolType}[]`
  | { tuple: { name: string; type: SolType }[] };

type PolicyV1 = {
  version: 1;
  schemaHash: bytes32;            // keccak256(canonicalSolidityAbiSignature) e.g. "(uint256,uint64)"
  transport: {
    method: "GET" | "POST";
    url: string;                  // https:// only, no redirects, no fragments
    headers?: { k: string; v: string }[];
    body?: string;                // canonical UTF-8 / JSON request body (POST only)
    pqHybridTls: boolean;         // require X25519MLKEM768 when true
    maxHeaderBytes: number;       // default 16384, hard cap 16384
    maxBodyBytes: number;         // default 1048576, hard cap 1048576
    timeoutMs: number;            // default 10000, hard cap 30000
  };
  program: {
    dslVersion: 1;                // pins exact nf-dsl-v1 semantics
    bindings: Record<string, string>;
    requires: string[];           // boolean invariants; any false aborts observation
    outputs: {
      name: string;
      solType: SolType;
      expr: string;
    }[];
  };
  time: {
    mode: "event" | "fetch";
    sourceTimeExpr?: string;      // required in "event" mode; returns uint64 ms
    maxSourceAgeMs?: number;      // required in "event" mode
    maxRequestDurationMs: number; // enforced inside circuit: observedAtMs - startedAtMs <= maxRequestDurationMs
  };
};
```

### Example `PolicyV1` (Binance BTC/USDT Spot Trade → `struct BtcPrice`)

```json
{
  "version": 1,
  "schemaHash": "0x...",
  "transport": {
    "method": "GET",
    "url": "https://api.binance.com/api/v3/trades?symbol=BTCUSDT&limit=1",
    "pqHybridTls": false,
    "maxHeaderBytes": 16384,
    "maxBodyBytes": 65536,
    "timeoutMs": 10000
  },
  "program": {
    "dslVersion": 1,
    "bindings": {
      "trade": "select_one($)"
    },
    "requires": [
      "trade.price != \"\"",
      "trade.time > 0"
    ],
    "outputs": [
      { "name": "price", "solType": "uint256", "expr": "parse_scaled_uint(trade.price, 8)" },
      { "name": "tradeTimeMs", "solType": "uint64", "expr": "uint(trade.time)" }
    ]
  },
  "time": {
    "mode": "event",
    "sourceTimeExpr": "uint(trade.time)",
    "maxSourceAgeMs": 60000,
    "maxRequestDurationMs": 10000
  }
}
```

---

## 3. Minimal Safe DSL Surface (`nf-dsl-v1`)

All expressions parse into a small static AST (~500–800 LoC in `packages/tee/core/dsl.rs`) shared across enclave execution and policy validation:

| Category | Functions / Operators | Rules & Bounds |
| --- | --- | --- |
| **JSON Selectors** | `a.b[0]`, `select_one(arr)`, `find_one(arr, field == literal)` | Strict JSON input (no duplicate keys, no trailing bytes, no raw floats unless read as string or exact integer). |
| **256-Bit Integer Math** | `parse_scaled_uint(s, scale)`, `parse_scaled_int(s, scale)`, `uint(x)`, `int(x)`, `add`, `sub`, `mul`, `div_half_even`, `min`, `max`, `clamp`, `median(list)` | Checked 256-bit arithmetic; overflow/underflow/div-by-zero aborts observation fail-closed. |
| **Bounded Strings & Bytes** | `trim(s)`, `lower(s)`, `upper(s)`, `slice(s, start, end)`, `split_at(s, delim, idx)`, `prefix_strip(s, p)`, `suffix_strip(s, p)`, `concat(a, b)`, `hex_to_bytes(s)`, `parse_iso8601_ms(s)` | UTF-8 byte bounds enforced; no regex engine; max intermediate byte length `65_536`. |
| **Boolean / Guards** | `==`, `!=`, `<`, `<=`, `>`, `>=`, `&&`, `\|\|`, `!` | Used in `program.requires`; every assertion must evaluate to `true`. |

---

## 4. Solidity ABI Struct Encoding Rules (EVM & SVM Parity)

`abiPayload` MUST match Solidity's `abi.encode(OurParsedType)` byte-for-byte so EVM consumers can run `abi.decode(payload, (OurParsedType))` with zero wrapper code:

1. **Static-Only Structs** (all fields are static: `uint*`, `int*`, `bool`, `address`, `bytes32`, fixed arrays/tuples of static types):
   - Encoded as flat 32-byte big-endian words with **no** leading `0x20` tuple offset (identical to `abi.encode(field0, field1, ...)`).
2. **Dynamic Structs** (any field contains `bytes`, `string`, `T[]`, or a dynamic nested tuple):
   - Encoded as a dynamic tuple: leading `0x0000...0020` (32-byte offset word) followed by standard ABI head/tail encoding of the struct fields.
3. **Canonical Reference Encoder:** Implemented via `alloy-dyn-abi` (`DynSolValue::Tuple(...).abi_encode_params()` for static vs `abi_encode()` for dynamic tuple wrapping—verified by differential fuzzing against Foundry `abi.encode(OurParsedType)`).
4. **Solana (SVM) Decoding Parity:**
   - SVM consumers consume the **exact same `abiPayload` bytes**.
   - Static structs decode directly from fixed 32-byte BE word slices (zero allocations, minimal compute units).
   - Dynamic structs decode via `alloy-sol-types` (`no_std`) or the shared `packages/tee/core` ABI reader.

### Differential Verification Gate
CI MUST run a differential fuzz suite (`packages/contracts/evm/test/AbiFuzz.t.sol` + Rust test harness) verifying byte-for-byte equality between `packages/tee/core/abi.rs` and Foundry `solc 0.8.30` `abi.encode(...)` across:
- Static flat structs (`uint256`, `int256`, `uint64`, `address`, `bool`, `bytes32`)
- Dynamic structs (`string`, `bytes`, `uint256[]`)
- Nested static and dynamic tuples
- Boundary values (`0`, `type(uint256).max`, `type(int256).min`, empty `bytes`/`string`, UTF-8 strings)
