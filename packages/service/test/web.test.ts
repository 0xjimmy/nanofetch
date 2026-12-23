import { test } from "bun:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { exampleObservation, examplePolicy, seededFeeds } from "../src/gateway/fixtures.ts";

const root = join(import.meta.dirname, "..");

test("V1 uses native Preact imports", async () => {
  const forbidden = /(?:\bfrom\s*|\b(?:import|require)\s*\(?\s*)["'](?:react|react-dom|preact\/compat)(?:\/|["'])/;
  for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (/^(dist|node_modules|\.wrangler)\//.test(file) || !/\.[cm]?[tj]sx?$/.test(file)) continue;
    assert.doesNotMatch(readFileSync(join(root, file), "utf8"), forbidden, file);
  }
});

const dist = join(root, "dist");
if (!await Bun.file(join(dist, "manifest.json")).exists()) {
  await Bun.$`bun run build`.cwd(root);
}
const { default: app } = await import("../dist/server/index.js");
const { policyHash } = exampleObservation.request;
const manifest = await Bun.file(join(dist, "manifest.json")).json();
const verifier = manifest.assets.verifier;

async function page(path: string, status = 200) {
  const response = await app.fetch(new Request("https://local.test" + path));
  assert.equal(response.status, status, path);
  assert.match(response.headers.get("content-type") ?? "", /^text\/html/);
  const body = await response.text();
  assert.match(body, /nanofetch\.dev · V1 preview · Mock local gateway/);
  return body;
}

test("all six routes render HTML with shared navigation and page content", async () => {
  for (const [path, heading] of [
    ["/", "What data does your app need?"], ["/feeds", "Feed collections"],
    ["/feeds/" + policyHash, "BTC/USD"], ["/playground", "Build and verify an observation"],
    ["/docs", "Quickstart"], ["/status", "Service status"],
  ] as const) {
    const body = await page(path);
    assert.ok(body.includes(heading), path);
    assert.match(body, /href="\/playground"/);
    if (path === "/feeds") {
      assert.ok(body.includes(">" + policyHash + "<"), "expected visible policyHash in /feeds");
    }
    if (path !== "/docs") {
      assert.match(body, /data-theme-init/);
      assert.match(body, /data-island="theme"/);
      assert.ok(body.includes(manifest.assets.client));
    }
  }
});

test("worker unavailable mode returns consistent 503 across API and pages", async () => {
  const { default: worker } = await import("../src/worker.ts");
  const env = { NANOFETCH_MODE: "disabled" } as never;
  const ctx = {} as never;
  const health = await worker.fetch(new Request("https://local.test/v1/health"), env, ctx);
  assert.equal(health.status, 503);
  const obs = await worker.fetch(new Request("https://local.test/v1/observe", { method: "POST" }), env, ctx);
  assert.equal(obs.status, 503);
  assert.equal(obs.headers.get("cache-control"), "private, no-store");
  const status = await worker.fetch(new Request("https://local.test/status"), env, ctx);
  assert.equal(status.status, 503);
  const statusBody = await status.text();
  assert.match(statusBody, /Not ready/);
  assert.doesNotMatch(statusBody, />Ready</);
});

test("feed details show public history and link to the selected policy", async () => {
  const feed = (await seededFeeds())[1]!.feed;
  const detail = await page("/feeds/" + feed.policyHash);
  assert.ok(detail.includes("/playground?policyHash=" + feed.policyHash));
  assert.match(detail, /data-slot="chart"/);
  assert.match(detail, /Public preview \(unverified\)/);
  assert.doesNotMatch(detail, /"signature"|registrationProof/);
  const playground = await page("/playground?policyHash=" + feed.policyHash);
  assert.ok(playground.includes(verifier));
  assert.ok(playground.includes("initialHash&quot;:&quot;" + feed.policyHash));
  assert.match(playground, /Test incomplete registration/);
});

test("missing pages and untracked hashes return HTML 404", async () => {
  for (const path of ["/does-not-exist", "/feeds/0x" + "00".repeat(32), "/feeds/invalid"]) {
    assert.match(await page(path, 404), /Page not found/);
  }
});

test("home and docs are static, docs ship zero scripts, verifier is unsplit", async () => {
  assert.deepEqual(manifest.pages.map((item: { path: string }) => item.path), ["/", "/docs"]);
  const docs = await Bun.file(join(dist, "public/docs/index.html")).text();
  for (const body of [docs, await page("/docs")]) {
    assert.doesNotMatch(body, /<script\b|data-island=|modulepreload/i);
    assert.match(body, /<details/);
  }
  assert.match(verifier, /^\/assets\/verifier\.worker-.*\.js$/);
  assert.deepEqual(manifest.files.find((file: { path: string }) => file.path === verifier).imports, []);
  assert.ok(await Bun.file(join(dist, "public", verifier)).exists());
});

test("the playground checks live and paid history receipts and rejects the example", async () => {
  const { requestReceipts } = await import("../src/web/receipts");
  const { handleGatewayRequest } = await import("../src/gateway/router");
  const { createMemoryGatewayStore } = await import("../src/gateway/store");
  const store = await createMemoryGatewayStore();
  const access: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const response = await handleGatewayRequest(request, { store });
      const method = response.headers.get("X-NanoFetch-Access");
      if (method) access.push(method);
      return response;
    },
  });
  const baseUrl = server.url.href;
  const verifierUrl = join(dist, "public", verifier);
  const input = { policyHash, observedAfterMs: Date.now() - 30_000 };
  const options = { baseUrl, verifierUrl, input };
  try {
    const live = await requestReceipts({ ...options, action: "live", payment: "API key" });
    assert.equal(live.length, 1);
    assert.ok(live[0]!.observedAtMs > input.observedAfterMs);
    assert.equal(live[0]!.tradeTimeMs, live[0]!.observedAtMs - 400);
    const history = await requestReceipts({ ...options, action: "history", payment: "x402" });
    assert.equal(history.length, 5);
    const policy = { ...examplePolicy, transport: { ...examplePolicy.transport, url: "https://oracle.example/price?asset=TEST" } };
    const custom = await requestReceipts({
      ...options, action: "live", input: { policy, observedAfterMs: input.observedAfterMs }, payment: "MPP",
    });
    assert.equal(custom[0]!.priceUsd, "$4.00000100");
    await assert.rejects(requestReceipts({ ...options, action: "example", payment: "MPP" }), /MISSING_REGISTRATION_PROOF/);
    assert.deepEqual(access, ["api-key", "x402", "mpp"]);
  } finally {
    await server.stop(true);
  }
});

test("remote pages use the bound gateway for all public data", async () => {
  const { createMemoryGatewayStore } = await import("../src/gateway/store");
  const { handleGatewayRequest } = await import("../src/gateway/router");
  const store = await createMemoryGatewayStore();
  store.feeds = [{ ...store.feeds[0]!, label: "Remote feed" }];
  store.health = { ...store.health, mode: "live", deployment: "remote-test" };
  const visited = new Set<string>();
  const gateway = (request: Request) => {
    visited.add(new URL(request.url).pathname);
    return handleGatewayRequest(request, { store });
  };
  for (const path of ["/feeds", "/feeds/" + policyHash, "/playground", "/status"]) {
    const response = await app.fetch(new Request("https://local.test" + path), { gateway, remote: true });
    assert.equal(response.status, 200, path);
    const body = await response.text();
    assert.match(body, path === "/status" ? /remote-test/ : /Remote feed/);
    assert.doesNotMatch(body, /Mock local gateway|ETH\/USD|nitro-v1-local-mock/);
  }
  for (const route of ["health", "feeds", "policies/" + policyHash, "feeds/" + policyHash + "/latest", "feeds/" + policyHash + "/history"]) {
    assert.ok(visited.has("/v1/" + route), route);
  }
});

test("remote pages return 503 when the gateway fails or returns non-V1 data", async () => {
  for (const gateway of [
    async () => { throw new Error("Offline"); },
    async () => new Response("<html>Beta</html>"),
    async () => Response.json({ unexpected: true }),
    async () => Response.json({ error: { code: "UNAVAILABLE", message: "Retry later" } }, { status: 502 }),
  ]) {
    for (const path of ["/feeds", "/feeds/" + policyHash, "/playground", "/status"]) {
      const response = await app.fetch(new Request("https://local.test" + path), { gateway, remote: true });
      assert.equal(response.status, 503, path);
      const body = await response.text();
      assert.match(body, /Gateway unavailable|Not ready/);
      assert.doesNotMatch(body, /Mock local gateway|BTC\/USD|nitro-v1-local-mock/);
    }
  }
});
