/// <reference types="bun" />
import { test } from "bun:test";
import assert from "node:assert/strict";
import observation from "../../../docs/examples/observation.json";
import example from "../../../docs/examples/policy.json";
import {
  canonicalJson, createNanoFetchClient, hashPolicy, hashRequest, NanoFetchError, parsePolicy, PolicyError, serializeRequest,
} from "../src/index.ts";

const policy = parsePolicy(example);
const { program, transport } = policy;
const source = JSON.stringify(example);
const post = { ...transport, method: "POST" } as const;
const wire = (t: typeof transport) => new TextDecoder().decode(serializeRequest(t));

test("review policy reproduces the exact wire bytes and both hashes", async () => {
  assert.deepEqual(parsePolicy(new TextEncoder().encode(source)), example);
  assert.equal(wire(transport), observation.wire);
  assert.equal(await hashRequest(transport), observation.expected.requestHash);
  assert.equal(await hashPolicy(policy), observation.expected.policyHash);
  const reordered = { ...program, outputs: [...program.outputs].reverse() };
  assert.deepEqual(parsePolicy({ ...policy, program: reordered }).program.outputs, reordered.outputs);
  for (const changed of [reordered, { ...program, requires: [] }]) {
    assert.notEqual(await hashPolicy({ ...policy, program: changed }), observation.expected.policyHash);
  }
});

test("raw policies retain escaped keys, integer syntax and Unicode until validation", async () => {
  const bad = [
    source.replace('"version"', '"ver\\u0073ion":1,"version"'),
    source.replace('"trade":', '"tr\\u0061de":"bad","trade":'),
    source.replace('"price"', '"\\udfff"'), source.replace("trade.price", "\ud800"),
    source.replace('"price"', '"\\ude00\\ud83d"'),
    source + "true", "\ufeff" + source, source.replace('"price"', "null"),
    ...["-0", "-1", "01", "1.0", "1e0", "1E+0", "9007199254740992"].map(n => source.replace(":1,", ":" + n + ",")),
  ];
  for (const raw of bad) assert.throws(() => parsePolicy(raw), PolicyError);
  assert.throws(() => parsePolicy(source.replace('"version":1', '"version":]')), { reason: "Expected a JSON value." });
  const invalid = new TextEncoder().encode(source);
  invalid[source.indexOf("trade.price")] = 255;
  for (const raw of [bad[0]!, invalid, source.padEnd(65_537)]) {
    const client = createNanoFetchClient({ baseUrl: "https://local.test", requestFetch: async () => new Response(raw) });
    await assert.rejects(client.getPolicy(observation.expected.policyHash), PolicyError);
    await assert.rejects(client.observe(observation.request), PolicyError);
  }
  const missing = createNanoFetchClient({
    baseUrl: "https://local.test",
    requestFetch: async () => Response.json({ error: { code: "NOT_FOUND", message: "Missing" } }, { status: 404 }),
  });
  await assert.rejects(missing.getPolicy(observation.expected.policyHash), error =>
    error instanceof NanoFetchError && error.status === 404 && error.code === "NOT_FOUND");
});

test("POST preserves query order, percent escapes and UTF-8 byte length", () => {
  const body = '{"10":"λ","2":true,"😀":"\\u000b"}';
  assert.equal(canonicalJson({ 2: true, 10: "λ", "😀": "\u000b", omitted: undefined }), body);
  assert.equal(canonicalJson([1, undefined]), "[1,null]");
  const headers = [{ k: "accept", v: "application/json" }, { k: "x-test", v: "a b" }];
  const t = { ...post, url: "https://example.org/a%2fb?b=2&a=%41", body, headers };
  assert.equal(wire(t), "POST /a%2fb?b=2&a=%41 HTTP/1.1\r\nHost: example.org\r\nAccept-Encoding: identity\r\n" +
    "Connection: close\r\naccept: application/json\r\nx-test: a b\r\nContent-Type: application/json\r\nContent-Length: 36\r\n\r\n" + body);
  assert.ok(wire({ ...transport, url: "https://example.org/?" }).startsWith("GET /? HTTP"));
  assert.throws(() => serializeRequest(post), { path: "policy.transport.body", reason: "Missing field." });
  for (const body of ["", "null", "[] ", "[1.0]", "1e2", "-1", "9007199254740992", '{"z":1,"a":2}',
    '{"a":0,"\\u0061":1}', '"\\ud800"', "[1,]", '{"a":true,}']) {
    assert.throws(() => serializeRequest({ ...post, body }), PolicyError);
  }
});

test("reject ambiguous targets, generated headers, credentials and header injection", () => {
  for (const url of ["http://a.b/", "https://a.b", "https://A.b/", "https://a.b:443/", "https://u@a.b/",
    "https://127.0.0.1/", "https://a-.b/", "https://a.b/#", "https://a.b/../x", "https://a.b/%2e./x",
    "https://a.b/a\\b", "https://a.b/x y", "https://a.b/%1", "https://a.b/\n", "https://a.b/{{id}}"]) {
    assert.throws(() => serializeRequest({ ...transport, url }), PolicyError, url);
  }
  const a = { k: "a", v: "1" };
  for (const headers of [[], [a, a], [{ k: "b", v: "1" }, a],
    ...["host", "connection", "accept-encoding", "content-length", "content-type", "keep-alive", "te", "trailer",
      "transfer-encoding", "upgrade", "cookie", "authorization", "x-api-key", "proxy-test", "A", "a:"].map(k => [{ k, v: "x" }]),
    ...["", " x", "x ", "a\rb", "é", "\t"].map(v => [{ k: "a", v }])]) {
    assert.throws(() => serializeRequest({ ...transport, headers }), PolicyError);
  }
});

test("reject unknown fields, missing fields, invalid durations and resource limits", () => {
  for (const extra of ["observedAfterMs", "label", "profileId", "caHash", "programLimits"]) {
    assert.throws(() => parsePolicy({ ...policy, [extra]: 1 }), { path: "policy." + extra });
  }
  for (const change of [{ body: "{}" }, { method: "POST" }, { pqHybridTls: 1 }, { timeoutMs: 10_001 },
    { timeoutMs: 0 }, { maxHeaderBytes: 16_385 }, { maxBodyBytes: 1_048_577 }, { maxBodyBytes: 0 }, { headers: undefined }]) {
    assert.throws(() => parsePolicy({ ...policy, transport: { ...transport, ...change } }), PolicyError);
  }
  for (const time of [{}, { maxRequestDurationMs: 30_001 }, { ...policy.time, observedAfterMs: 1 }]) {
    assert.throws(() => parsePolicy({ ...policy, time }), PolicyError);
  }
  parsePolicy({ ...policy, time: { maxRequestDurationMs: 30_000 }, transport: { ...transport, timeoutMs: 30_000, maxBodyBytes: 1_048_576 } });
});

test("schema diagnostics identify invalid fields and preserve tuple order", () => {
  const output = program.outputs[0]!;
  const tuple = [{ name: "z", type: "int8" }, { name: "a", type: { array: "uint256", length: 2 } }];
  const parse = (changes: object) => parsePolicy({ ...policy, program: { ...program, ...changes } });
  const outputs = [{ ...output, type: { tuple } }];
  assert.deepEqual(parse({ outputs }).program.outputs, outputs);
  assert.throws(() => parse({ outputs: [{ ...output, type: "uint7" }] }), {
    path: "policy.program.outputs[0].type",
  });
  for (const type of ["int", "uint0", "int7", "uint264", "bytes12", { tuple: [] }, { tuple: [tuple[0], tuple[0]] },
    { array: "bool", length: 0 }, { array: "bool", tuple }, { array: "bool", length: 1.5 }]) {
    assert.throws(() => parse({ outputs: [{ ...output, type }] }), PolicyError);
  }
  for (const name of ["true", "false", "observedAtMs", "0abc", "x".repeat(65)]) {
    assert.throws(() => parse({ bindings: { [name]: "1" } }), PolicyError);
  }
  for (const outputs of [[], [output, output], [{ ...output, expr: " " }], [{ ...output, expr: "observedAtMs" }]]) {
    assert.throws(() => parse({ outputs }), PolicyError);
  }
  assert.throws(() => parse({ outputs: [{ ...output, name: "!" }] }), { path: "policy.program.outputs[0].name" });
  const nested = (n: number) => "(".repeat(n) + "true" + ")".repeat(n);
  parse({ requires: [nested(32), '$.value == "[(]"'] });
  assert.throws(() => parse({ requires: [nested(33)] }), PolicyError);
  parse({ bindings: { t: "$.observedAtMs" }, requires: ["observedAtMs > t"] });
});

test("policy, body, framing and depth limits accept the boundary and reject one more", () => {
  parsePolicy(source.padEnd(65_536));
  assert.throws(() => parsePolicy(source.padEnd(65_536) + " "), PolicyError);
  const large = (n: number) => ({ ...policy, program: { ...program, requires: ['"' + "λ".repeat(n) + '"'] } });
  assert.throws(() => parsePolicy(large(32_768)), PolicyError);
  const body = '"' + "a".repeat(65_534) + '"';
  serializeRequest({ ...post, body });
  assert.throws(() => serializeRequest({ ...post, body: body + " " }), PolicyError);
  const url = transport.url + "a".repeat(16_384 - serializeRequest(transport).length);
  assert.equal(serializeRequest({ ...transport, url }).length, 16_384);
  assert.throws(() => serializeRequest({ ...transport, url: url + "a" }), PolicyError);
  const nested = (n: number) => "[".repeat(n) + "0" + "]".repeat(n);
  serializeRequest({ ...post, body: nested(32) });
  assert.throws(() => serializeRequest({ ...post, body: nested(33) }), PolicyError);
  const wrapArray = (n: number): unknown => n === 0 ? "uint256" : { array: wrapArray(n - 1) };
  const wrapTuple = (n: number): unknown => n === 0 ? "uint256" : { tuple: [{ name: "a", type: wrapTuple(n - 1) }] };
  const withType = (type: unknown) => ({ ...policy, program: { ...program, outputs: [{ ...program.outputs[0]!, type }] } });
  parsePolicy(withType(wrapArray(28)));
  assert.throws(() => parsePolicy(withType(wrapArray(29))), PolicyError);
  parsePolicy(withType(wrapTuple(9)));
  assert.throws(() => parsePolicy(withType(wrapTuple(10))), PolicyError);
  const sparse = Array(1);
  Object.assign(sparse, { extra: 1 });
  assert.throws(() => parsePolicy({ ...policy, program: { ...program, requires: sparse } }), PolicyError);
});
