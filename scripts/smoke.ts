import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNanoFetchClient } from "@nanofetch/sdk";
import { unstable_dev } from "wrangler";
import { loadHistorySnapshot } from "./history-snapshot.ts";
import { gatewayConfig, loadConfig, publicAccess } from "./nf/config.ts";
import { applyLocalD1Migrations, service, workerConfig } from "./nf/d1.ts";
import { withLocalBinPath } from "./nf/exec.ts";

const { config } = loadConfig();
const gateway = gatewayConfig(config);
const directory = await mkdtemp(join(tmpdir(), "nanofetch-smoke-"));
let worker: Awaited<ReturnType<typeof unstable_dev>> | undefined;
try {
  applyLocalD1Migrations(directory);
  const apiKey = "nf_live_" + randomBytes(32).toString("base64url");
  const hash = createHash("sha256").update(apiKey).digest("hex");
  execFileSync("wrangler", [
    "d1", "execute", "SERVICE_DB", "--local", "--persist-to", directory, "--config", workerConfig,
    "--command", `INSERT INTO api_keys (id, label, key_hash, created_at_ms) VALUES ('smoke', 'smoke', '${hash}', ${Date.now()})`,
  ], { env: { ...withLocalBinPath(), WRANGLER_SEND_METRICS: "false" } });

  // Wrangler resolves module aliases from the working directory.
  process.chdir(service);
  worker = await unstable_dev(`${service}/src/cloudflare/worker.ts`, {
    config: workerConfig, ip: "127.0.0.1", port: 0, inspectorPort: 0, envFiles: [],
    local: true, persist: true, persistTo: directory, logLevel: "error",
    vars: { NANOFETCH_GATEWAY_CONFIG: JSON.stringify(gateway) },
    experimental: { disableDevRegistry: true, disableExperimentalWarning: true, forceLocal: true },
  });

  const baseUrl = "http://127.0.0.1:" + worker.port;
  async function get(path: string, status = 200) {
    const response = await fetch(baseUrl + path, { redirect: "manual", signal: AbortSignal.timeout(10000) });
    assert.equal(response.status, status, path);
    return response;
  }
  async function error(path: string, status: number, code: string) {
    assert.partialDeepStrictEqual(await (await get(path, status)).json(), { error: { code } });
  }

  const home = await (await get("/")).text();
  assert.equal(home, await readFile(`${service}/dist/public/index.html`, "utf8"));
  const asset = home.match(/"(\/assets\/[^"]+\.js)"/)?.[1];
  assert.ok(asset, "Missing client script");
  assert.equal(await (await get(asset)).text(), await readFile(`${service}/dist/public${asset}`, "utf8"));
  const snapshot = await loadHistorySnapshot(baseUrl);
  assert.equal(snapshot.from, 1798803107094);
  assert.equal(snapshot.to, 1798858561000);
  for (const path of ["/feeds", "/playground", "/docs", "/status"]) {
    const response = await get(path);
    assert.match(response.headers.get("content-type") ?? "", /^text\/html/);
    assert.match(await response.text(), /<h1\b/i);
  }

  assert.deepEqual(await (await get("/api/access")).json(), publicAccess(config));
  const client = createNanoFetchClient({ baseUrl, apiKey });
  const feeds = await client.getFeeds();
  assert.ok(Array.isArray(feeds) && feeds.length > 0);
  assert.deepEqual(await (await get("/api/health")).json(), {
    ok: true, ready: false, collector: "unconfigured", feeds: feeds.length,
  });
  const { policyHash } = feeds[0]!;
  await error(`/api/feeds/${policyHash}/latest`, 404, "NO_VALUE");

  const page = client.prepareHistory({ policyHash, from: 1, to: Date.now() });
  const empty = { items: [], nextCursor: null };
  assert.deepEqual(await page.execute(), empty);
  assert.deepEqual(await page.execute(), empty);
  await assert.rejects(client.observe({ policyHash, observedAfterMs: Date.now() - 1000 }), {
    status: 503, code: "COLLECTOR_UNAVAILABLE",
  });
  assert.deepEqual(await client.getHistory({ policyHash, from: 1, to: Date.now() }), empty);
  await error("/api/feeds/bad/latest", 400, "INVALID_REQUEST");
  await error("/api/missing", 404, "NOT_FOUND");
  await get("/missing", 404);
  console.log("Local Worker passed asset, HTML, D1, payment replay and collector checks.");
} finally {
  try {
    await worker?.stop();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
