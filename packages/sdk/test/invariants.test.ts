/// <reference types="bun" />
import { BLS, GNARK } from "../src/suites.ts";
import { test } from "bun:test";
import { isHash, isHex } from "viem";
import assert from "node:assert/strict";
import example from "../../../docs/examples/policy.json";
import observation from "../../../docs/examples/observation.json";
import registration from "../../../docs/examples/registration.json";
import {
  abiSignature, authorizationTerms, canonicalJson, createAbiDecoder, createNanoFetchClient, createPolicyVerifier,
  decodeAbi, decodePayload, encodeAbi, evaluatePolicy, hashPolicy, hashRequest, NanoFetchError,
  parseAccess, parseMppChallenge, parseObservation, parsePaymentReceipt, parsePolicy, parseResponse, parseSession,
  parseStrictJson, parseX402Challenge, PolicyError, readApiResponse, serializeRequest, toViemAbiParameter, verifyHistory, verifyLive,
  type AbiType, type AbiValues, type Policy,
} from "../src/index.ts";

const verification = { sigSuite: BLS, proofScheme: GNARK } as const;
const policy = parsePolicy(example);
const { program, transport } = policy;
const { expected } = observation;
const session = parseSession(registration.session);
const result = parseObservation(observation.result);
const { policyHash } = observation.request;
assert.ok(isHash(policyHash));
const request = { ...observation.request, policyHash };
const { observedAtMs: now } = result;
const tradeTime = observation.response[0]!.time;
const max = 2n ** 256n - 1n;
const word = (n: number) => n.toString(16).padStart(64, "0");

function expression(expr: string, type: AbiType = "uint256", bindings: Record<string, string> = {}, requires: string[] = []): Policy {
  return { ...policy, program: { dslVersion: 1, bindings, requires, outputs: [{ name: "out", type, expr }] } };
}

function run(expr: string, type: AbiType = "uint256", body = "{}") {
  return evaluatePolicy(expression(expr, type), body, now).values.out;
}

test("the review vectors agree on request bytes, hashes, schema, price and session", async () => {
  assert.equal(new TextDecoder().decode(serializeRequest(transport)), observation.wire);
  assert.equal(await hashRequest(transport), expected.requestHash);
  assert.equal(await hashPolicy(policy), policyHash);
  assert.equal(abiSignature(program.outputs), observation.tupleSignature);
  assert.equal(result.keyHash, session.keyHash);
  assert.equal(session.deploymentId, expected.deploymentId);
  assert.deepEqual(decodePayload(result.payload), { price: 400000100n, priceUsd: "$4.00000100", tradeTimeMs: tradeTime });
  for (const price of ['"4.00000100"', "4.000001", "4000001e-6"]) {
    const body = `[{"price":${price},"time":${tradeTime}}]`;
    const { payload, values } = evaluatePolicy(policy, body, now);
    assert.equal(payload, result.payload);
    assert.deepEqual(decodeAbi(program.outputs, payload), values);
    assert.equal(encodeAbi(program.outputs, values), payload);
  }
});

test("source freshness includes both boundaries and rejects one millisecond beyond each", () => {
  const body = JSON.stringify(observation.response);
  for (const ms of [-1000, 30000]) assert.equal(evaluatePolicy(policy, body, tradeTime + ms).payload, result.payload);
  for (const ms of [-1001, 30001]) assert.throws(() => evaluatePolicy(policy, body, tradeTime + ms), /Guard failed/);
});

test("strict JSON checks unused keys and preserves raw response numbers", () => {
  const raw = JSON.stringify(policy);
  parsePolicy(raw.padEnd(65_536));
  for (const bad of [raw.padEnd(65_537), raw + "null", raw.replace('"version"', '"ver\\u0073ion":1,"version"'),
    ...["1.0", "1e0", "null", "-0", "9007199254740992"].map(n => raw.replace(":1,", ":" + n + ","))]) {
    assert.throws(() => parsePolicy(bad), PolicyError);
  }
  for (const bad of ['{"a":[{"b":1,"\\u0062":2}]}', '"\\ud800"', "[1,]", "01", "1.", "1e", "null true", "[".repeat(33) + "]".repeat(33)]) {
    assert.throws(() => parseResponse(bad), PolicyError);
    assert.throws(() => parseStrictJson(bad), PolicyError);
  }
  assert.throws(() => parsePolicy(Uint8Array.of(255)), /UTF-8/);
  assert.equal(run("$.x", "uint256", '{"x":9007199254740993,"other":[null,1e9999999]}'), 9007199254740993n);
  assert.throws(() => run("1", "uint256", "0".padEnd(65_537)), /maxBodyBytes/);
});

test("POST uses canonical UTF-8 and rejects ambiguous request targets, headers and limits", () => {
  const body = canonicalJson({ 2: true, 10: "λ" });
  assert.equal(body, '{"10":"λ","2":true}');
  const post = { ...transport, method: "POST", body, url: "https://a.b/x%2fy?z=1&a=2" } as const;
  const wire = new TextDecoder().decode(serializeRequest(post));
  assert.ok(wire.startsWith("POST /x%2fy?z=1&a=2 HTTP/1.1\r\n"));
  assert.ok(wire.endsWith("Content-Length: 20\r\n\r\n" + body));
  for (const body of ["null", "[1.0]", "1e2", "-1", '{"z":1,"a":2}', '{"a":0,"\\u0061":1}']) {
    assert.throws(() => serializeRequest({ ...post, body }), PolicyError);
  }
  for (const url of ["http://a.b/", "https://a.b:443/", "https://user@a.b/", "https://a.b/%2e./x", "https://a.b/%1"]) {
    assert.throws(() => serializeRequest({ ...transport, url }), PolicyError);
  }
  for (const change of [{ timeoutMs: 10_001 }, { maxHeaderBytes: 16_385 }, { maxBodyBytes: 1_048_577 }, { headers: [] },
    ...["host", "x-api-key", "cookie", "transfer-encoding"].map(k => ({ headers: [{ k, v: "abc" }] }))]) {
    assert.throws(() => parsePolicy({ ...policy, transport: { ...transport, ...change } }), PolicyError);
  }
});

test("policy validation checks dependencies, types and scopes even in skipped branches", () => {
  for (const expr of ["true || missing", "false && 1", "true || min(1)", "observedAtMs > 0", "!".repeat(32) + "true"]) {
    assert.throws(() => parsePolicy(expression(expr, "bool")), PolicyError);
  }
  for (const expr of ["map($, x => map($, x => x))", "filter($, x => 1)", "map($, observedAtMs => 1)", "map($, x => uint8(x))"]) {
    assert.throws(() => run(expr, { array: "uint16" }, "[]"), PolicyError);
  }
  assert.throws(() => parsePolicy(expression("1", "uint256", { a: "map($, x => b)", b: "a" })), /cycle/);
  assert.equal(run("true || $.missing == 1", "bool"), true);
  let type: AbiType = { tuple: [{ name: "a", type: "uint8" }] };
  for (let i = 0; i < 25; i++) type = { array: type };
  assert.deepEqual(parsePolicy(expression("$", type)).program.outputs[0]?.type, type);
  assert.throws(() => parsePolicy(expression("$", { array: type })), /depth/);
});

test("decimal operations reduce before bounds checks and never use floating point", () => {
  const ratio = `(decimal(${max}) / ${max - 1n})`;
  assert.equal(run(`${ratio} + ${ratio} == decimal(${max}) / ${max >> 1n}`, "bool"), true);
  assert.equal(run('decimal("1.00000000000000001") > 1 && 1 == decimal("1.00") && decimal("-0.25") < 0', "bool"), true);
  assert.equal(run('decimal("10e-78") > 0', "bool"), true);
  assert.equal(run('int8(floor(decimal("-1.9")))', "int8"), -2n);
  assert.equal(run('int8(ceil(decimal("-1.9")))', "int8"), -1n);
  for (const invalid of ['decimal("-0.1")', 'decimal("1e-78")', 'decimal("1e1000000000")', 'decimal(" 2")',
    `decimal(${max}) + 1 - 1`, `decimal(1) / ${max} / 2`]) assert.throws(() => run(`uint256(${invalid})`), PolicyError);
  for (const body of ["1.25", "125e-2", '"1.25"']) {
    assert.throws(() => run("$ > 1", "bool", body), PolicyError);
    assert.equal(run("decimal($) > 1", "bool", body), true);
  }
});

test("integer arithmetic checks width, sign, division, powers and casts", () => {
  assert.equal(run("2**3**2 + 3*4 - 1"), 523n);
  assert.equal(run("0**0"), 1n);
  assert.equal(run("-7 % -3", "int256"), -1n);
  assert.equal(run("uint8(255) + uint16(1)", "uint16"), 256n);
  for (const expr of ["1 - 2", "0 / 0", "2**256", "uint8(256)", "uint8(255) + uint8(1)", "int8(-128) / int8(-1)", "1 + -1"]) {
    assert.throws(() => run(`uint256(${expr})`), PolicyError, expr);
  }
  assert.throws(() => run("1", "uint8"), /cast/);
  assert.equal(run('slice("a😀b", 1, 5)', "string"), "😀");
  assert.throws(() => run('slice("é", 1, 1)', "string"), /UTF-8/);
});

test("the trade example filters before mapping and folds exact values in order", () => {
  const trades = '{"trades":[{"valid":true,"price":"1.25","size":2},{"valid":false},{"valid":true,"price":4e-1,"size":3}]}';
  const total = expression("uint128(total * 100)", "uint128", {
    accepted: "filter($.trades, trade => trade.valid)",
    values: "map(accepted, trade => decimal(trade.price) * trade.size)",
    total: "fold(values, decimal(0), (acc, value) => acc + value)",
  }, ["total > 0"]);
  assert.equal(evaluatePolicy(total, trades, now).payload, "0x" + word(370));
  assert.throws(() => evaluatePolicy(total, '{"trades":[]}', now), /Guard failed/);
  assert.equal(run("fold($, 10, (acc,x) => acc - x)", "uint256", "[1,2,3]"), 4n);
  assert.throws(() => run("fold($, uint8(0), (a,x) => a+1)", "uint8", "[]"), /uint8/);
});

test("Hyperliquid requires one match and a valid index in the second array", () => {
  const data = '[{"universe":[{"name":"ETH"},{"name":"BTC"}]},[{"markPx":"2500"},{"markPx":"64250.125"}]]';
  const idx = 'find_index($[0].universe, asset => asset.name == "BTC")';
  const mark = expression("uint128(decimal(ctx.markPx) * 10**8)", "uint128", { idx, ctx: "$[1][idx]" });
  assert.equal(run(idx, "uint256", data), 1n);
  assert.equal(evaluatePolicy(mark, data, now).payload, "0x" + word(6425012500000));
  for (const bad of [data.replace("ETH", "BTC"), data.replace("BTC", "SOL"), data.replace(',{"markPx":"64250.125"}', "")]) {
    assert.throws(() => evaluatePolicy(mark, bad, now), PolicyError);
  }
  for (const i of ["-1", "2**64", '"1"', "true", "decimal(1)"]) assert.throws(() => run(`$[${i}]`, "uint256", "[1,2]"));
});

test("array visits, comparisons, conversion and guards share the step and byte limits", () => {
  const zeros = JSON.stringify(Array(4095).fill(0));
  const sum = "uint128(fold($, 0, (acc,x) => acc + x))";
  assert.equal(run(sum, "uint128", zeros), 0n);
  assert.throws(() => run(`uint128(${sum})`, "uint128", zeros), /steps/);
  assert.throws(() => run("map($, x => x)", { array: "uint256" }, JSON.stringify(Array(5500).fill(1))), /steps/);
  assert.throws(() => run("median($)", "uint256", JSON.stringify(Array.from({ length: 201 }, (_, i) => 201 - i))), /steps/);
  const guard = "fold($.items, true, (ok,x) => ok && x == $.label)";
  const bounded = { ...expression("1", "uint256", {}, [guard]), transport: { ...transport, maxBodyBytes: 1_048_576 } };
  const label = "a".repeat(65_536);
  const compare = (n: number) => evaluatePolicy(bounded, JSON.stringify({ label, items: Array(n).fill(label) }), now);
  assert.equal(compare(8).values.out, 1n);
  assert.throws(() => compare(9), /byte limit/);
});

const single = (type: AbiType) => [{ name: "value", type }];
function roundTrip(type: AbiType, value: AbiValues["value"]) {
  const schema = single(type);
  const payload = encodeAbi(schema, { value });
  const decoded = decodeAbi(schema, payload);
  assert.deepEqual(decoded, { value });
  assert.equal(encodeAbi(schema, decoded), payload);
  return payload;
}

test("viem receives one named tuple with validated fields and array dimensions", () => {
  const type: AbiType = { array: { array: { tuple: [{ name: "n", type: "int16" }] }, length: 2 } };
  assert.deepEqual(toViemAbiParameter(single(type)), { type: "tuple", components: [
    { name: "value", type: "tuple[2][]", components: [{ name: "n", type: "int16" }] },
  ] });
  roundTrip(type, [[{ n: -1n }, { n: 2n }]]);
  roundTrip({ tuple: [{ name: "__proto__", type: "uint8" }] }, { ["__proto__"]: 1n });
  for (const name of ["", "1x", "é", "a".repeat(65)]) {
    assert.throws(() => toViemAbiParameter([{ name, type }]));
  }
  assert.throws(() => toViemAbiParameter([...single(type), ...single(type)]));
  for (const bad of ["int0", "uint7", "int264", { tuple: [] }, { array: "bool", length: 0 }] satisfies AbiType[]) {
    assert.throws(() => toViemAbiParameter(single(bad)));
  }
  let nested: AbiType = "bool";
  for (let i = 0; i < 32; i++) nested = { array: nested };
  assert.equal(abiSignature(single(nested)), "(bool" + "[]".repeat(32) + ")");
  assert.throws(() => toViemAbiParameter(single({ array: nested })));
});

test("the ABI codec rejects coercions, dirty address padding and oversized arrays", () => {
  assert.throws(() => encodeAbi(single("bool"), { value: true, extra: false }));
  assert.throws(() => encodeAbi(single("uint8"), { value: "1" }));
  assert.throws(() => encodeAbi(single("string"), { value: "\ud800" }));
  for (const value of ["0x0", "0xAA", "0xzz"]) assert.throws(() => encodeAbi(single("bytes"), { value }));
  assert.throws(() => encodeAbi(single({ array: "bool", length: 2 }), { value: [true] }));
  for (const type of [{ array: "bool" }, { array: "bool", length: 2049 }] satisfies AbiType[]) {
    assert.throws(() => encodeAbi(single(type), { value: Array(2049).fill(true) }));
  }
  assert.equal(roundTrip({ array: "bool", length: 2048 }, Array(2048).fill(true)).length, 2 + 2 * 65_536);
  const decode = createAbiDecoder(single("address"));
  assert.throws(() => decode(`0x01${"00".repeat(31)}`));
  assert.throws(() => decode(`0x${"00".repeat(12)}${"AB".repeat(20)}`));
  assert.throws(() => decode(`0x${"00".repeat(65_537)}`));
});

test("every ABI integer width accepts both endpoints and rejects overflow", () => {
  for (let width = 8; width <= 256; width += 8) {
    for (const signed of [true, false]) {
      const type: AbiType = signed ? `int${width}` : `uint${width}`;
      const bound = 1n << BigInt(signed ? width - 1 : width);
      const min = signed ? -bound : 0n;
      for (const value of [min, bound - 1n]) roundTrip(type, value);
      for (const value of [min - 1n, bound]) assert.throws(() => encodeAbi(single(type), { value }));
    }
  }
  assert.throws(() => decodeAbi(single("int8"), `0x${word(255)}`));
});

test("ABI offsets are relative to each tuple or array and tails use exact lengths and padding", () => {
  const type: AbiType = { array: { tuple: [
    { name: "flags", type: { array: "bool", length: 2 } },
    { name: "tags", type: { array: "string", length: 2 } },
    { name: "raw", type: "bytes" },
  ] } };
  const payload = roundTrip(type, [{ flags: [true, false], tags: ["é", ""], raw: "0xdead" }]);
  assert.equal(abiSignature(single(type)), "((bool[2],string[2],bytes)[])");
  assert.equal(payload, "0x" + [32, 32, 1, 32, 1, 0, 128, 288, 64, 128, 2].map(word).join("") +
    "c3a9".padEnd(64, "0") + word(0) + word(2) + "dead".padEnd(64, "0"));
  for (const bad of [payload + "00", payload.slice(0, -1) + "1", payload.replace(word(288), word(128)), payload.replace("c3a9", "ffff")]) {
    assert.ok(isHex(bad));
    assert.throws(() => decodeAbi(single(type), bad));
  }
  roundTrip("address", "0x" + "ab".repeat(20));
  roundTrip("bytes32", "0x" + "ab".repeat(32));
  const value = "0x" + "ab".repeat(65_536 - 96);
  assert.equal(roundTrip("bytes", value).length, 2 + 2 * 65_536);
  assert.throws(() => encodeAbi(single("bytes"), { value: value + "aa" }));
});

const price = { asset: "token.v2-USD_1", network: "eip155:123456", amount: "10", expiresInSeconds: 60 };
function terms(observation = price, historyPage = price) {
  return parseAccess({ version: 1, methods: { x402: { observation, historyPage } } });
}

test("authorization covers only the selected EVM price and product", () => {
  const original = authorizationTerms(terms(), "x402", "observation");
  const changed = { ...price, network: "eip155:1", amount: max.toString() };
  assert.equal(authorizationTerms(terms(price, changed), "x402", "observation"), original);
  assert.notEqual(authorizationTerms(terms(changed), "x402", "observation"), original);
  assert.throws(() => authorizationTerms(terms(), "mpp", "historyPage"));
  for (const patch of [{ network: "eip155:0" }, { network: "eip155:01" }, { asset: "a b" }, { asset: "x".repeat(33) },
    { amount: "0" }, { amount: "01" }, { amount: String(max + 1n) }, { expiresInSeconds: 2 ** 53 },
    { recipient: "0x" + "0".repeat(40) }, { recipient: "0xff" }, { unknown: true }]) {
    assert.throws(() => terms({ ...price, ...patch }));
  }
});

const baseUrl = "https://gateway.example";
const history = { policyHash, from: now, to: now + 1 };
const error = { code: "PAYMENT_REQUIRED", message: "Choose a payment method." };

test("the client rejects malformed hashes and noncanonical hex fields", () => {
  const client = createNanoFetchClient({ baseUrl });
  for (const hash of ["0x01", `0x${"AB".repeat(32)}`] as const) {
    assert.throws(() => client.prepareHistory({ ...history, policyHash: hash }));
    assert.throws(() => parseObservation({ ...result, keyHash: hash }));
  }
  for (const hex of ["0x", "0xa", "0xAA", "0xzz"]) {
    assert.throws(() => parseObservation({ ...result, payload: hex }));
    assert.throws(() => parseSession({ ...session, registrationProof: hex }));
  }
});

test("health has four public fields and gateway errors preserve status, code and message", async () => {
  const health = { ok: true, ready: false, collector: "unconfigured", feeds: 0 };
  const read = (data: unknown) => createNanoFetchClient({ baseUrl, requestFetch: async () => Response.json(data) }).getHealth();
  assert.deepEqual(await read(health), health);
  for (const patch of [{ feeds: -1 }, { feeds: 2 ** 53 }, { ready: 1 }, { collector: "offline" }, { extra: true }]) {
    await assert.rejects(read({ ...health, ...patch }), /Invalid/);
  }
  await assert.rejects(readApiResponse(Response.json({ error, status: 402 }, { status: 402 })), e =>
    e instanceof NanoFetchError && e.status === 402 && e.code === error.code && e.message === error.message);
  await assert.rejects(readApiResponse(Response.json({ error: { code: 1 } }, { status: 503 })), /Invalid error/);
  await assert.rejects(readApiResponse(new Response('{"ok":true,"ok":false}')), /Invalid JSON/);
});

test("the SDK checks response size before parsing JSON", async () => {
  const body = "0".padStart(2 * 1024 * 1024);
  assert.equal(await readApiResponse(new Response(body)), 0);
  await assert.rejects(readApiResponse(new Response(body + " ")), { code: "INVALID_RESPONSE" });
  const client = createNanoFetchClient({ baseUrl, requestFetch: async () => new Response(body) });
  await assert.rejects(client.getPolicy(policyHash), /exceeds 65,536 bytes/);
});

test("paid observations require verifier trust before any request", async () => {
  for (const method of ["x402", "mpp"] as const) {
    const client = createNanoFetchClient({
      baseUrl, payment: { method, authorize: () => assert.fail() }, requestFetch: async () => assert.fail(),
    });
    await assert.rejects(client.observe(request), /VERIFIER_UNAVAILABLE/);
  }
});

test("explicit API key retry keeps the original request, cutoff and key and checks live freshness", async () => {
  const attempts: RequestInit[] = [];
  const client = createNanoFetchClient({ verification, baseUrl, apiKey: "key", async requestFetch(url, init) {
    if (url.pathname === "/api/sessions/" + session.keyHash) {
      assert.deepEqual([...new Headers(init.headers)], []);
      return Response.json(session);
    }
    attempts.push(init);
    if (attempts.length === 1) throw new Error("connection lost");
    return Response.json(result);
  } });
  const input = { policy: structuredClone(policy), observedAfterMs: now };
  const purchase = client.prepareObservation(input);
  input.observedAfterMs--;
  input.policy.time.maxRequestDurationMs = 1;
  await assert.rejects(purchase.execute(), /Request failed/);
  assert.equal(attempts.length, 1);
  await assert.rejects(purchase.execute(), /INVALID_CUTOFF/);
  assert.equal(attempts.length, 2);
  for (const init of attempts) {
    assert.equal(new Headers(init.headers).get("Idempotency-Key"), purchase.idempotencyKey);
    assert.equal(new Headers(init.headers).get("X-API-Key"), "key");
    assert.deepEqual(JSON.parse(String(init.body)), { policy, observedAfterMs: now });
  }
  assert.notEqual(client.prepareObservation(request).idempotencyKey, purchase.idempotencyKey);
});

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64");
const offer = { x402Version: 2, accepts: [{ ...price, scheme: "exact", payTo: "0x" + "ab".repeat(20) }] };
const mpp = 'Payment realm="one, two", id="abc", method="tempo", intent="charge", request="e30", expires="2030-01-01T00:00:00Z"';

for (const method of ["x402", "mpp"] as const) {
  test(method + " answers one challenge, keeps the key and delivers the receipt", async () => {
    const x402 = method === "x402";
    const challenge = x402 ? encode(offer) : mpp;
    const receipt = { success: true, transaction: "tx", description: "café" };
    const attempts: Headers[] = [];
    const receipts: unknown[] = [];
    const client = createNanoFetchClient({ baseUrl, payment: {
      method, authorize(req) {
        assert.equal(req.product, "historyPage");
        assert.equal(req.idempotencyKey, "purchase");
        assert.equal(req.challenge, challenge);
        if (x402) assert.deepEqual(parseX402Challenge(req.challenge), offer);
        else assert.equal(parseMppChallenge(req.challenge).realm, "one, two");
        return "credential";
      },
      onReceipt({ receipt }) { receipts.push(parsePaymentReceipt(method, receipt)); },
    }, async requestFetch(url, init) {
      assert.equal(url.searchParams.get("policyHash"), policyHash);
      attempts.push(new Headers(init.headers));
      if (attempts.length === 1) return Response.json({ error }, {
        status: 402, headers: { [x402 ? "Payment-Required" : "WWW-Authenticate"]: challenge },
      });
      return Response.json({ items: [], nextCursor: null }, {
        headers: { [x402 ? "Payment-Response" : "Payment-Receipt"]: encode(receipt) },
      });
    } });
    await client.prepareHistory(history, "purchase").execute();
    const header = x402 ? "Payment-Signature" : "Authorization";
    assert.equal(attempts[0]?.has(header), false);
    assert.equal(attempts[1]?.get(header), x402 ? "credential" : "Payment credential");
    assert.deepEqual(attempts.map(h => h.get("Idempotency-Key")), ["purchase", "purchase"]);
    assert.deepEqual(receipts, [receipt]);
  });
}

test("payment parsers reject malformed or ambiguous headers", () => {
  for (const header of ["!", encode({}), encode({ x402Version: 2, accepts: [null] }), btoa('{"x":1,"x":2}')]) {
    assert.throws(() => parseX402Challenge(header));
  }
  for (const header of ['Basic realm="one"', 'Payment id="abc"', mpp + ', ID="x"', mpp + ",", mpp + " junk"]) {
    assert.throws(() => parseMppChallenge(header));
  }
  assert.throws(() => parsePaymentReceipt("mpp", encode([])));
});

test("history checks the pinned policy and session without sending credentials on public requests", async () => {
  const client = createNanoFetchClient({ baseUrl, apiKey: "key", async requestFetch(url, init) {
    if (url.pathname === "/api/history") return Response.json({ items: [result], nextCursor: null });
    assert.equal(new Headers(init.headers).has("X-API-Key"), false);
    if (url.pathname === "/api/policies/" + policyHash) return Response.json(policy);
    assert.equal(url.pathname, "/api/sessions/" + result.keyHash);
    return Response.json({ ...session, registrationProof: "0x01" });
  } });
  await assert.rejects(client.getHistory(history), /VERIFIER_UNAVAILABLE/);
});

test("both verification modes reject missing proofs and fail closed on supplied proofs", async () => {
  const verifier = await createPolicyVerifier(policy);
  const limits = { observedAfterMs: now - 1, nowMs: now };
  for (const record of [session, { ...session, registrationProof: "0x01" }] as const) {
    const error = "registrationProof" in record ? "VERIFIER_UNAVAILABLE" : "MISSING_REGISTRATION_PROOF";
    for (const outcome of [Reflect.apply(verifyLive, null, [result, record, policyHash, limits]), Reflect.apply(verifyHistory, null, [result, record, policyHash]),
      verifier.verifyLive(result, record, limits, verification), verifier.verifyHistory(result, record, verification)]) {
      assert.deepEqual(outcome, { ok: false, error });
    }
  }
  const live = (nowMs: number) => verifier.verifyLive(result, session, { ...limits, nowMs }, verification);
  for (const ms of [-1000, 60000]) assert.deepEqual(live(now + ms), { ok: false, error: "MISSING_REGISTRATION_PROOF" });
  for (const ms of [-1001, 60001]) assert.deepEqual(live(now + ms), { ok: false, error: "NOT_LIVE" });
  for (const row of [{ ...result, startedAtMs: session.issuedAtMs - 1 }, { ...result, startedAtMs: now + 1 },
    { ...result, observedAtMs: session.expiresAtMs }, { ...result, observedAtMs: result.startedAtMs + 10001 }]) {
    assert.deepEqual(verifier.verifyHistory(row, session, verification), { ok: false, error: "INVALID_TIMES" });
  }
  assert.deepEqual(verifier.verifyHistory({ ...result, payload: "0xff" }, session, verification), { ok: false, error: "INVALID_PAYLOAD" });
});
