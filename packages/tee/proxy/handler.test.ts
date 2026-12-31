import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { issueTicket } from "../fleet/service.ts";
import { createProxy } from "./handler.ts";

const manifestDigest = "0x" + "a".repeat(64);
const jobId = "b".repeat(64);
const env = {
  COLLECTOR_TOKEN: "collector", COLLECTOR_IP: "10.42.1.10", PROVER_TOKEN: "prover",
  TICKET_SECRET: "secret", MANIFEST_DIGEST: manifestDigest,
};
const headers = { Authorization: "Bearer collector" };
const ticket = issueTicket("secret", manifestDigest, jobId, Date.now() + 60_000);
const health = { httpMethod: "GET", path: "/health", headers };
const prover = { ...health, path: "/prover/health", headers: { ...headers, "X-Prover-Ticket": ticket } };
const proof = {
  jobId, sessionGeneration: 1, manifestDigest, evidenceDigest: "digest", releaseTag: "release", caHash: "ca",
  keyHash: "hash", publicKey: "key", ttlSeconds: 60, attestationDocument: "private",
};
const prove = { ...prover, httpMethod: "POST", path: "/prover/prove", body: JSON.stringify(proof) };
const observe = { headers, httpMethod: "POST", path: "/observe", body: JSON.stringify({
  command: "collect", replicaId: "i-test", bootGeneration: 1, sessionGeneration: 1, keyHash: "key", jobId,
  attemptGeneration: 1, policyHash: "policy", policy: {}, programLimits: {},
}) };

test("REST proxy forwards only service credentials to the pinned hosts", async () => {
  const calls: string[] = [];
  const proxy = createProxy(env, async (url, init) => {
    const sent = new Headers(init?.headers);
    assert.equal(sent.has("X-Prover-Ticket"), false);
    assert.equal(init?.redirect, "error");
    assert.ok(init?.signal);
    calls.push([init.method, url, sent.get("authorization")].join(" "));
    return Response.json({ ok: true });
  });
  for (const event of [health, observe, prover, prove]) assert.equal((await proxy(event)).statusCode, 200);
  assert.deepEqual(calls, [
    "GET http://10.42.1.10:8080/health Bearer collector", "POST http://10.42.1.10:8080/observe Bearer collector",
    "GET http://10.42.1.20:8081/health Bearer prover", "POST http://10.42.1.20:8081/prove Bearer prover",
  ]);
});

test("the proxy forwards both session keys and rejects extra proof fields", async () => {
  const { session } = JSON.parse(readFileSync(new URL("../tests/vectors/dual-key-v1.json", import.meta.url), "utf8"));
  const { keyHash, publicKey, publicKeys } = session;
  const job = { ...proof, keyHash, publicKey, publicKeys };
  const body = JSON.stringify(job);
  const proxy = createProxy(env, async (_, init) => {
    assert.equal(init?.body, body);
    return Response.json({ ok: true });
  });
  assert.equal((await proxy({ ...prove, body })).statusCode, 200);
  assert.equal((await proxy({ ...prove, body: JSON.stringify({ ...job, extra: true }) })).statusCode, 400);
});

test("invalid routes, credentials, commands, tickets and proof bindings never reach either host", async () => {
  let calls = 0;
  const proxy = createProxy(env, async () => { calls++; return Response.json({}); });
  for (const invalid of [
    { ...health, headers: {} }, { ...health, path: "/admin" }, { ...health, body: "{}" },
    { ...health, multiValueHeaders: { authorization: ["Bearer collector", "another"] } },
    { ...health, queryStringParameters: { url: "public" } }, { ...observe, isBase64Encoded: true },
    { ...observe, body: " ".repeat(66_560) + observe.body }, { ...observe, body: '{"command":"delete"}' },
    { ...prove, headers }, { ...prove, body: JSON.stringify({ ...proof, jobId: "c".repeat(64) }) },
    { ...prove, body: JSON.stringify({ ...proof, manifestDigest: "other" }) },
    ...[ticket + "x", issueTicket("wrong", manifestDigest, jobId, Infinity), issueTicket("secret", manifestDigest, jobId, 1),
      issueTicket("secret", "other", jobId, Infinity)].map(value => ({ ...prover, headers: { ...headers, "X-Prover-Ticket": value } })),
  ]) assert.ok((await proxy(invalid)).statusCode >= 400);
  assert.equal(calls, 0);
});

test("redirects, oversized replies and upstream failures expose no private data", async () => {
  for (const result of [Response.redirect("https://example.com"), new Response("private", { status: 409 }),
    Response.json({ value: "private".repeat(3000) }), undefined]) {
    const proxy = createProxy(env, async () => {
      if (!result) throw new Error("private");
      return result;
    });
    const reply = await proxy(health);
    assert.equal(reply.statusCode, result?.status === 409 ? 409 : 502);
    assert.doesNotMatch(reply.body, /private/);
  }
});
