import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  createNanoFetchClient, hashPolicy, parseMppChallenge, parsePaymentReceipt, parseX402Challenge,
  parseObservation, parseSession, type HistoryPage, type ObservationResult, type PublicFeedValue,
} from "@nanofetch/sdk";
import { evm, Mppx } from "mppx/client";
import { Types } from "mppx/x402";
import { getAddress, keccak256, pad, toBytes, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import observation from "../../../docs/examples/observation.json";
import registration from "../../../docs/examples/registration.json";
import { gatewayConfig, publicAccess } from "../../../scripts/nf/config.ts";
import { catalog } from "../src/catalog.ts";
import { createArchive } from "../src/cloudflare/archive.ts";
import { refreshTrackedFeeds } from "../src/cloudflare/collector.ts";
import { readPoolConfig } from "../src/cloudflare/config.ts";
import { allowedOrigin, bindings, config, origin } from "./bindings.ts";

const { policy } = catalog[0]!;
const policyHash = await hashPolicy(policy);
const query = { policyHash, from: 1, to: 2 };
const history = `history?policyHash=${policyHash}&from=1&to=2`;
const empty = { items: [], nextCursor: null };
type Service = Awaited<ReturnType<typeof bindings>>;

function transport({ gateway }: Service) {
  return {
    baseUrl: origin,
    async requestFetch(url: URL, init: RequestInit) {
      const response = await gateway(new Request(url, init));
      if (response.ok) assert.equal(response.status, 200);
      return response;
    },
  };
}

async function failure(response: Response, status: number, code: string) {
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  assert.equal(body.error.code, code);
}

async function issueKey({ db }: Service) {
  const key = crypto.randomUUID();
  const hash = new Bun.CryptoHasher("sha256").update(key).digest("hex");
  await db.prepare("INSERT INTO api_keys (id, label, key_hash, created_at_ms) VALUES (?, 'test', ?, ?)")
    .bind(crypto.randomUUID(), hash, Date.now()).run();
  return { "X-API-Key": key };
}

async function assertEmpty({ db, env }: Service) {
  for (const table of ["purchases", "policies", "observations", "sessions"]) {
    assert.equal(await db.prepare(`SELECT count(*) AS n FROM ${table}`).first("n"), 0, table);
  }
  assert.equal((await env.EVIDENCE_BUCKET.list()).objects.length, 0);
}

test("discovery reports public terms and empty feeds, and rejects ambiguous requests", async () => {
  await using service = await bindings();
  const { request } = service;
  const client = createNanoFetchClient(transport(service));
  const expectedFeeds = service.settings.tracked.length || catalog.length;
  assert.deepEqual(await client.getHealth(), { ok: true, ready: false, collector: "unconfigured", feeds: expectedFeeds });
  const access = await request("access", { headers: { Origin: allowedOrigin } });
  assert.equal(access.status, 200);
  assert.equal(access.headers.get("Cache-Control"), "no-store");
  assert.equal(access.headers.get("Access-Control-Allow-Origin"), allowedOrigin);
  assert.deepEqual(await access.json(), publicAccess(config));
  const feeds = await client.getFeeds();
  assert.equal(feeds.length, expectedFeeds);
  assert.ok(feeds.some(feed => feed.label === "XLM/USD perpetual mark"));
  assert.deepEqual(await client.getFeedSummaries(), feeds.map(feed => ({ feed, items: [] })));
  assert.deepEqual(await client.getPolicy(policyHash), policy);
  await failure(await request("sessions/" + registration.session.keyHash), 404, "SESSION_NOT_FOUND");
  await failure(await request(`feeds/${policyHash}/latest`), 404, "NO_VALUE");
  await failure(await request("unknown"), 404, "NOT_FOUND");
  const wrong = await request("observe");
  assert.equal(wrong.headers.get("Allow"), "POST");
  assert.equal(wrong.headers.get("Cache-Control"), "private, no-store");
  await failure(wrong, 405, "METHOD_NOT_ALLOWED");
  for (const path of ["feeds?extra=1", history + "&from=1"]) {
    await failure(await request(path), 400, "INVALID_REQUEST");
  }
});

test("configuration errors keep access and observation responses out of caches", async () => {
  await using service = await bindings();
  const raw = Buffer.from(JSON.stringify(service.settings), "utf8").toString("base64");
  service.env.NANOFETCH_GATEWAY_CONFIG = undefined;
  const access = await service.request("access");
  await failure(access, 503, "UNAVAILABLE");
  assert.equal(access.headers.get("Cache-Control"), "no-store");
  const observe = await service.request("observe", { method: "POST" });
  await failure(observe, 503, "UNAVAILABLE");
  assert.equal(observe.headers.get("Cache-Control"), "private, no-store");
  const mid = Math.ceil(raw.length / 2);
  service.env.NANOFETCH_GATEWAY_CONFIG_PARTS = "2";
  service.env.NANOFETCH_GATEWAY_CONFIG_PART_0 = raw.slice(0, mid);
  service.env.NANOFETCH_GATEWAY_CONFIG_PART_1 = raw.slice(mid);
  const chunked = await service.request("access");
  assert.equal(chunked.status, 200);
});

test("a failed collection releases quota, a retry spends once and revocation blocks replay", async () => {
  const settings = gatewayConfig(config);
  settings.access.methods.api = { units: 1, windowSeconds: 86400 };
  await using service = await bindings({ settings });
  const { request, db } = service;
  const key = await issueKey(service);
  const headers = { ...key, "Idempotency-Key": "purchase" };
  await failure(await request("observe", {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ policy, observedAfterMs: 1 }),
  }), 503, "COLLECTOR_UNAVAILABLE");
  await assertEmpty(service);
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await request(history, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Cache-Control"), "private, no-store");
    assert.equal(response.headers.get("X-NanoFetch-Access"), "api-key");
    assert.deepEqual(await response.json(), empty);
  }
  assert.equal(await db.prepare("SELECT count(*) AS n FROM purchases").first("n"), 1);
  await failure(await request(history + "&limit=1", { headers }), 409, "PURCHASE_CONFLICT");
  await failure(await request(history, { headers: key }), 429, "QUOTA_EXCEEDED");
  await db.prepare("UPDATE api_keys SET revoked = 1").run();
  await failure(await request(history, { headers }), 401, "INVALID_API_KEY");
});

test("x402 offers Base and Stellar, verifies exact terms and releases only confirmed purchases", async () => {
  const network = "stellar:testnet";
  const asset = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
  const payTo = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
  const transaction = "ab".repeat(32);
  const calls: string[] = [];
  let valid = true;
  let unavailable = "";
  const paid = { success: true, network, transaction };
  let settlement = paid;
  using server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      calls.push(path);
      assert.equal(request.method, "POST");
      assert.equal(request.headers.get("Authorization"), "Bearer test");
      const body = await request.json();
      assert.deepEqual(body, { x402Version: 2, paymentPayload: signed(body.paymentPayload.payload.transaction), paymentRequirements: accepted });
      if (path === unavailable) return new Response(null, { status: 503 });
      if (path === "/verify") return Response.json({ isValid: valid });
      assert.equal(path, "/settle");
      return Response.json(settlement);
    },
  });
  const variant = structuredClone(config);
  variant.gateway.payments.preset = "base-mainnet-usdc";
  variant.gateway.payments.extraRails = [{
    network, asset, recipient: payTo, facilitatorUrl: server.url.href, areFeesSponsored: true, bearerTokenEnv: "X402_TOKEN",
  }];
  variant.gateway.access.x402!.historyPage = { amount: "10000", expiresInSeconds: 120 };
  const settings = gatewayConfig(variant, { recipient: privateKeyToAccount(generatePrivateKey()).address, rpcUrl: server.url.href });
  await using service = await bindings({ settings });
  Object.assign(service.env, { X402_TOKEN: "test" });
  const response = await service.request(history);
  await failure(response, 402, "PAYMENT_REQUIRED");
  const { accepts, resource, x402Version } = parseX402Challenge(response.headers.get("Payment-Required")!);
  assert.equal(x402Version, 2);
  assert.equal(accepts.length, 2);
  assert.equal(accepts[0]!.network, "eip155:8453");
  assert.equal(accepts[0]!.amount, "10000");
  const accepted = accepts[1]!;
  assert.deepEqual(accepted, {
    scheme: "exact", network, asset, payTo, amount: "100000", maxTimeoutSeconds: 120, extra: { areFeesSponsored: true },
  });
  function signed(transaction: string) {
    return { x402Version, resource, accepted, payload: { transaction } };
  }
  const submit = (payment: unknown) => service.request(history, {
    headers: { "Payment-Signature": btoa(JSON.stringify(payment)) },
  });
  const payment = signed("AAAA");
  for (const patch of [
    { network: "stellar:pubnet" }, { amount: "1" }, { payTo: asset }, { asset: payTo }, { scheme: "other" },
    { extra: {} }, { maxTimeoutSeconds: 121 },
  ]) await failure(await submit({ ...payment, accepted: { ...accepted, ...patch } }), 402, "INVALID_PAYMENT");
  for (const patch of [{ resource: { url: origin } }, { x402Version: 1 }, { payload: { transaction: 1 } }]) {
    await failure(await submit({ ...payment, ...patch }), 402, "INVALID_PAYMENT");
  }
  assert.deepEqual(calls, []);
  valid = false;
  await failure(await submit(payment), 402, "INVALID_PAYMENT");
  assert.deepEqual(calls, ["/verify"]);
  valid = true;
  for (let i = 0; i < 2; i++) {
    const result = await submit(payment);
    assert.equal(result.status, 200);
    assert.deepEqual(parsePaymentReceipt("x402", result.headers.get("Payment-Response")!), paid);
  }
  assert.deepEqual(calls, ["/verify", "/verify", "/settle", "/verify"]);
  settlement = { ...paid, success: false };
  await failure(await submit(signed("BBBB")), 402, "PAYMENT_REJECTED");
  settlement = { ...paid, network: "stellar:pubnet" };
  await failure(await submit(signed("CCCC")), 503, "SETTLEMENT_PENDING");
  settlement = { ...paid, transaction: "0x" + transaction };
  await failure(await submit(signed("DDDD")), 503, "SETTLEMENT_PENDING");
  await failure(await submit(signed("DDDD")), 503, "SETTLEMENT_PENDING");
  assert.deepEqual(calls.slice(-3), ["/verify", "/settle", "/verify"]);
  unavailable = "/verify";
  await failure(await submit(signed("EEEE")), 402, "INVALID_PAYMENT");
  unavailable = "/settle";
  await failure(await submit(signed("FFFF")), 503, "SETTLEMENT_PENDING");
});

test("x402 and MPP settle signed authorizations once and recover interrupted transfers from token events", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const recipient = privateKeyToAccount(generatePrivateKey()).address;
  const variant = structuredClone(config);
  variant.gateway.payments.preset = "base-mainnet-usdc";
  variant.gateway.access.x402!.historyPage.amount = "123";
  variant.gateway.access.mpp!.historyPage.amount = "456";
  let outcome: "paid" | "uncertain" | "rejected" = "paid";
  let settlements = 0;
  let authorization: Types.ExactEip3009Payload["authorization"];
  const rpc: string[] = [];
  const transaction = () => keccak256(toBytes(authorization.nonce));
  using server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const body = await request.json();
      if (request.method === "POST" && new URL(request.url).pathname === "/settle") {
        settlements++;
        authorization = Types.ExactEip3009PayloadSchema.parse(body.paymentPayload.payload).authorization;
        if (outcome === "uncertain") return new Response(null, { status: 500 });
        return Response.json({ network, success: outcome === "paid", transaction: transaction(), payer: account.address });
      }
      const { id, method, params } = body;
      rpc.push(method);
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
      const event = { address: tokenAddress, transactionHash: transaction(), removed: false };
      const from = pad(account.address).toLowerCase();
      const used = { ...event, topics: [keccak256(toBytes("AuthorizationUsed(address,bytes32)")), from, authorization.nonce] };
      const paid = { ...event, data: toHex(BigInt(authorization.value), { size: 32 }),
        topics: [keccak256(toBytes("Transfer(address,address,uint256)")), from, pad(recipient).toLowerCase()] };
      switch (method) {
        case "eth_chainId": return reply(toHex(chainId));
        case "eth_blockNumber": return reply("0x10000");
        case "eth_getLogs":
          assert.deepEqual(params[0].topics, used.topics);
          return reply([used]);
        case "eth_getTransactionReceipt":
          assert.equal(params[0], transaction());
          return reply({ ...event, status: "0x1", logs: [used, paid] });
        default: return new Response(null, { status: 400 });
      }
    },
  });
  const settings = gatewayConfig(variant, { recipient, facilitatorUrl: server.url.href, rpcUrl: server.url.href });
  const { network, chainId, tokenAddress, eip712Name, eip712Version } = settings.payments;
  await using service = await bindings({ settings });
  service.env.MPP_SECRET_KEY = crypto.getRandomValues(new Uint8Array(32)).toHex();
  const challenge = await service.request(history);
  await failure(challenge, 402, "PAYMENT_REQUIRED");
  const offer = parseX402Challenge(challenge.headers.get("Payment-Required")!).accepts[0]!;
  assert.deepEqual([offer.network, offer.asset, offer.payTo, offer.amount], [network, getAddress(tokenAddress), recipient, "123"]);
  const mpp = parseMppChallenge(challenge.headers.get("WWW-Authenticate")!);
  assert.deepEqual([mpp.realm, mpp.method, mpp.intent], [settings.payments.realm, "evm", "charge"]);

  const wallet = Mppx.create({ polyfill: false, methods: [evm.charge({
    account, networks: [chainId], currencies: [tokenAddress], authorization: { name: eip712Name, version: eip712Version },
  })] });
  for (const method of ["x402", "mpp"] as const) {
    const initial = settlements;
    const header = method === "x402" ? "Payment-Required" : "WWW-Authenticate";
    const credentials = new Map<string, string>();
    const receipts: string[] = [];
    const client = createNanoFetchClient({ ...transport(service), payment: {
      method,
      async authorize({ idempotencyKey, challenge }) {
        const saved = credentials.get(idempotencyKey);
        if (saved) return saved;
        const signed = await wallet.createCredential(new Response(null, { status: 402, headers: { [header]: challenge } }));
        const credential = signed.replace(/^Payment /, "");
        credentials.set(idempotencyKey, credential);
        return credential;
      },
      onReceipt({ receipt }) { receipts.push(receipt); },
    } });
    function checkReceipt(index: number) {
      const receipt = parsePaymentReceipt(method, receipts[index]!);
      if (method === "x402") assert.deepEqual([receipt.success, receipt.network, receipt.transaction], [true, network, transaction()]);
      else assert.deepEqual([receipt.status, receipt.method, receipt.reference], ["success", "evm", transaction()]);
    }

    outcome = "paid";
    const first = client.prepareHistory(query);
    assert.deepEqual(await first.execute(), empty);
    assert.equal(authorization!.value, settings.access.methods[method]!.historyPage.amount);
    checkReceipt(0);
    assert.deepEqual(await first.execute(), empty);
    assert.equal(receipts[1], receipts[0]);
    await assert.rejects(client.prepareHistory({ ...query, to: 3 }, first.idempotencyKey).execute(),
      { status: 409, code: "PURCHASE_CONFLICT" });
    assert.equal(settlements, initial + 1);

    outcome = "uncertain";
    const interrupted = client.prepareHistory(query);
    await assert.rejects(interrupted.execute(), { status: 503, code: "SETTLEMENT_PENDING" });
    assert.deepEqual(await interrupted.execute(), empty);
    assert.deepEqual(rpc.splice(0), ["eth_chainId", "eth_blockNumber", "eth_getLogs", "eth_getTransactionReceipt"]);
    checkReceipt(2);
    assert.equal(settlements, initial + 2);

    outcome = "rejected";
    await assert.rejects(client.getHistory(query), { status: 402, code: "PAYMENT_REJECTED" });
    assert.equal(settlements, initial + 3);
    const rows = await service.db.prepare("SELECT status FROM purchases WHERE buyer = ?")
      .bind(method + ":" + account.address.toLowerCase()).all();
    assert.deepEqual(rows.results, [{ status: "success" }, { status: "success" }]);
  }
}, 20_000);

// These records exercise the storage schema. Only the collector path checks provenance.
const session = parseSession({ ...registration.session, registrationProof: "0x01" });
const result = parseObservation(observation.result);
const start = 1_800_000_000_000;
function reading(offset: number, price: number) {
  const observedAtMs = start + offset;
  return { ...result, observedAtMs, startedAtMs: observedAtMs - 1,
    payload: toHex(price * 1e8, { size: 32 }) };
}

test("D1 and R2 preserve tied observations, snapshot cursors, public values and UTC candles", async () => {
  await using service = await bindings();
  const { db, env, settings, request } = service;
  const archive = await createArchive(db, env.EVIDENCE_BUCKET, settings);
  const save = (row: ObservationResult) => archive.save(policyHash, policy, row, session);
  const rows = [
    reading(10, 3), reading(20, 1), reading(30, 2),
    reading(60_000, 7), reading(65_000, 4), reading(65_000, 5), reading(70_000, 6),
  ];
  await Promise.all([...rows, rows[0]!].map(save));
  assert.equal((await env.EVIDENCE_BUCKET.list()).objects.length, rows.length + 2);
  const client = createNanoFetchClient(transport(service));
  assert.deepEqual(await client.getSession(session.keyHash), session);
  const range = { from: start + 10, to: start + 75_000 };
  assert.deepEqual((await client.getFeedSeries(policyHash, { ...range, bucket: 60_000 })).items, [
    { time: start, open: 3, high: 3, low: 1, close: 2 },
    { time: start + 60_000, open: 7, high: 7, low: 4, close: 6 },
  ]);

  const key = await issueKey(service);
  const search = `from=${range.from}&to=${range.to}&limit=2`;
  const paid = `history?policyHash=${policyHash}&${search}`;
  const free = `feeds/${policyHash}/history?${search}`;
  async function page<T>(path: string, cursor?: string): Promise<HistoryPage<T>> {
    const response = await request(path + (cursor ? "&cursor=" + cursor : ""), { headers: path === paid ? key : {} });
    assert.equal(response.status, 200);
    return response.json();
  }
  const publicPage = await page<PublicFeedValue>(free);
  const signedPage = await page<ObservationResult>(paid);
  assert.ok(publicPage.nextCursor && signedPage.nextCursor);
  assert.notEqual(publicPage.nextCursor, signedPage.nextCursor);
  for (const [path, headers, misplaced] of [[free, {}, signedPage.nextCursor], [paid, key, publicPage.nextCursor]] as const) {
    await failure(await request(path + "&cursor=" + "0".repeat(64), { headers }), 400, "INVALID_REQUEST");
    await failure(await request(path + "&cursor=" + misplaced, { headers }), 400, "INVALID_REQUEST");
  }

  // This backfill belongs on the second page of a new query only.
  await save(reading(62_000, 8));
  async function remaining<T>(path: string, first: HistoryPage<T>) {
    const items = [...first.items];
    let cursor = first.nextCursor;
    while (cursor) {
      assert.ok(items.length < rows.length);
      const next = await page<T>(path, cursor);
      assert.ok(next.items.length > 0 && next.items.length <= 2);
      items.push(...next.items);
      cursor = next.nextCursor;
    }
    return items;
  }
  const signed = await remaining(paid, signedPage);
  assert.deepEqual(signed.map(row => row.observedAtMs), rows.map(row => row.observedAtMs).reverse());
  assert.deepEqual(new Set(signed), new Set(rows));
  const publicValues = signed.map(({ payload, observedAtMs }) => ({ payload, observedAtMs }));
  assert.deepEqual(await remaining(free, publicPage), publicValues);
  assert.deepEqual(await client.getFeedLatest(policyHash), publicValues[0]!);
  const summary = (await client.getFeedSummaries()).find(row => row.feed.policyHash === policyHash)!;
  assert.deepEqual(summary.items, (await client.getFeedHistory(policyHash, range)).items);
  assert.equal(summary.items.length, rows.length + 1);
});

test("a stored proof survives retirement and cannot cross a deployment or manifest", async () => {
  await using service = await bindings();
  const { db, env, settings } = service;
  const pool = readPoolConfig(JSON.stringify({
    manifestDigest: "0x" + "aa".repeat(32), deploymentId: session.deploymentId,
    releaseTag: observation.inputs.releaseTag, caHash: observation.inputs.caHash,
    ttlSeconds: 86400, renewBeforeSeconds: 900, market: "spot", fleetUrl: "https://fleet.example", sharingGroup: "test",
  }));
  const store = await createArchive(db, env.EVIDENCE_BUCKET, { ...settings, pool });
  await store.saveSession(session);
  await store.saveSession(session);
  await assert.rejects(store.saveSession({ ...session, registrationProof: "0x02" }));
  assert.deepEqual(await store.session(session.keyHash), session);
  assert.equal(await store.latest(policyHash), undefined);
  await store.save(policyHash, policy, reading(10, 3), session);
  for (const changed of [
    { ...settings, pool, deployment: "another" },
    { ...settings, pool: { ...pool, manifestDigest: pool.caHash } },
  ]) {
    const other = await createArchive(db, env.EVIDENCE_BUCKET, changed);
    assert.equal(await other.session(session.keyHash), undefined);
    assert.equal(await other.latest(policyHash), undefined);
    await other.saveSession(session);
  }
  const isolated = await createArchive(db, env.EVIDENCE_BUCKET, { ...settings, pool: { ...pool, sharingGroup: "other" } });
  assert.deepEqual(await isolated.session(session.keyHash), session);
  assert.equal(await isolated.latest(policyHash), undefined);
});

function scheduledSettings(collectorUrl: string) {
  const settings = gatewayConfig(config, { collectorUrl });
  settings.approvedSources = [policyHash];
  settings.tracked = [{ policyHash, intervalSeconds: 3600 }];
  settings.pool = readPoolConfig(JSON.stringify({
    manifestDigest: "0x" + "aa".repeat(32), deploymentId: session.deploymentId,
    releaseTag: observation.inputs.releaseTag, caHash: observation.inputs.caHash,
    ttlSeconds: 86400, renewBeforeSeconds: 900, market: "spot", fleetUrl: "https://fleet.example", sharingGroup: "test",
  }));
  return settings;
}

test("an hourly feed recovers on the next tick and records only one reading", async () => {
  await using service = await bindings({ settings: scheduledSettings("https://proxy.example") });
  let attempts = 0;
  Object.defineProperty(service.env, "POOL_COORDINATOR", {
    value: { getByName: () => ({ async fetch(url: string) {
      if (url === "https://pool/tick") return new Response(null, { status: 204 });
      if (++attempts === 1) return Response.json({ error: { code: "COLLECTOR_UNAVAILABLE" } }, { status: 503 });
      return Response.json({ result: reading(10, 3), session });
    } }) },
  });
  const now = Date.now;
  try {
    Date.now = () => start + 10;
    await refreshTrackedFeeds(service.env);
    assert.equal(await service.db.prepare("SELECT count(*) AS n FROM schedules").first("n"), 0);
    await Promise.all([refreshTrackedFeeds(service.env), refreshTrackedFeeds(service.env)]);
    await refreshTrackedFeeds(service.env);
    assert.equal(attempts, 2);
    assert.equal(await service.db.prepare("SELECT count(*) AS n FROM schedules").first("n"), 1);
    assert.equal(await service.db.prepare("SELECT count(*) AS n FROM observations").first("n"), 1);
  } finally {
    Date.now = now;
  }
});

test("PoolCoordinator rejects the legacy HTTP collector without charging either buyer", async () => {
  let calls = 0;
  using collector = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      assert.equal(new URL(request.url).pathname, "/observe");
      assert.equal((await request.json()).policyHash, policyHash);
      calls++;
      await Bun.sleep(100);
      return Response.json({ result: reading(10, 3), session });
    },
  });
  const settings = scheduledSettings(collector.url.href);
  settings.approvedSources = [];
  await using service = await bindings({ settings, coordinator: true });
  const headers = { ...await issueKey(service), "Content-Type": "application/json" };
  const observe = () => service.request("observe", {
    method: "POST", headers, body: JSON.stringify({ policyHash, observedAfterMs: start }),
  });
  const results = await Promise.all([observe(), observe()]);
  for (const response of results) await failure(response, 503, "COLLECTOR_UNAVAILABLE");
  await refreshTrackedFeeds(service.env);
  assert.equal(await service.db.prepare("SELECT count(*) AS n FROM schedules").first("n"), 0);
  settings.approvedSources = [policyHash];
  await Promise.all([refreshTrackedFeeds(service.env), refreshTrackedFeeds(service.env)]);
  // The unavailable collector must not consume the hourly interval.
  assert.equal(await service.db.prepare("SELECT count(*) AS n FROM schedules").first("n"), 0);
  assert.equal(calls, 0);
  await assertEmpty(service);
}, 20_000);

test("wildcard CORS permits cross-origin health checks but denies cross-origin previews", async () => {
  await using service = await bindings({ settings: gatewayConfig(config, { corsOrigins: ["*"] }) });
  const headers = { Origin: allowedOrigin };
  const health = await service.request("health", { headers });
  assert.equal(health.status, 200);
  assert.equal(health.headers.get("Access-Control-Allow-Origin"), "*");
  const denied = await service.request("preview", {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ method: "GET", url: "https://api.example.com/data" }),
  });
  await failure(denied, 403, "ORIGIN_DENIED");
  assert.equal(denied.headers.get("Cache-Control"), "private, no-store");
  assert.equal(denied.headers.get("X-Content-Type-Options"), "nosniff");
});

test("preview restricts origins and public HTTPS requests, shares sanitized KV hits and limits misses per IP", async () => {
  await using service = await bindings({ coordinator: true });
  const url = "https://api.example.com/data";
  const preview = (input: object, headers: Record<string, string> = {}) => service.request("preview", {
    method: "POST", body: JSON.stringify({ method: "GET", url, ...input }),
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2.1", ...headers },
  });
  for (const target of ["http://api.example.com", "https://localhost", "https://127.0.0.1",
    "https://169.254.169.254", "https://db.internal", "https://api.example.com:8443"]) {
    await failure(await preview({ url: target }), 400, "INVALID_REQUEST");
  }
  for (const k of ["authorization", "cookie"]) {
    await failure(await preview({ headers: [{ k, v: "private" }] }), 400, "INVALID_REQUEST");
  }
  await failure(await preview({}, { "Content-Type": "text/plain" }), 400, "INVALID_REQUEST");
  await failure(await preview({}, { Origin: allowedOrigin }), 403, "ORIGIN_DENIED");

  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = new Proxy(original, {
    apply(target, receiver, args) {
      const input = args[0];
      if (new URL(input instanceof Request ? input.url : input).origin !== "https://api.example.com") {
        return Reflect.apply(target, receiver, args);
      }
      calls++;
      return Promise.resolve(Response.json({ secret: "private", rows: [{ token: "private", price: 42 }] }));
    },
  });
  try {
    const miss = await preview({}, { Origin: origin });
    assert.equal(miss.status, 200);
    assert.equal(miss.headers.get("Cache-Control"), "private, no-store");
    assert.equal(miss.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(miss.headers.get("X-NanoFetch-Cache"), "MISS");
    const snapshot = await miss.json();
    assert.deepEqual(snapshot.data, { rows: [{ price: 42 }] });
    const hit = await preview({}, { "CF-Connecting-IP": "192.0.2.2" });
    assert.equal(hit.headers.get("X-NanoFetch-Cache"), "HIT");
    assert.deepEqual(await hit.json(), snapshot);
    assert.equal(calls, 1);
    for (let i = 1; i < 20; i++) assert.equal((await preview({ url: url + "?i=" + i })).status, 200);
    await failure(await preview({ url: url + "?i=20" }), 429, "RATE_LIMITED");
    assert.equal(calls, 20);
    assert.equal((await preview({})).headers.get("X-NanoFetch-Cache"), "HIT");
  } finally {
    globalThis.fetch = original;
  }
}, 20_000);
