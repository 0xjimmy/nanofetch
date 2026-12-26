import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { unstable_dev } from "wrangler";
import { loadConfig, publicAccess } from "./nf/config.ts";

const access = publicAccess(loadConfig().config);
const service = "packages/service";
const worker = await unstable_dev(`${service}/src/cloudflare/worker.ts`, {
  config: `${service}/wrangler.jsonc`,
  ip: "127.0.0.1",
  port: 0,
  inspectorPort: 0,
  local: true,
  persist: false,
  envFiles: [],
  vars: { NANOFETCH_ACCESS: access },
  logLevel: "error",
  experimental: { disableDevRegistry: true, disableExperimentalWarning: true, forceLocal: true },
});

async function get(path: string, status = 200) {
  const response = await worker.fetch(path, { redirect: "manual", signal: AbortSignal.timeout(10000) });
  assert.equal(response.status, status, path);
  return response;
}

try {
  const home = await (await get("/")).text();
  assert.equal(home, await readFile(`${service}/dist/public/index.html`, "utf8"));
  const asset = home.match(/"(\/assets\/[^"]+\.js)"/)?.[1];
  assert.ok(asset, "Missing client script");
  assert.equal(await (await get(asset)).text(), await readFile(`${service}/dist/public${asset}`, "utf8"));
  assert.match(await (await get("/feeds")).text(), /<h1[^>]*>Curated Feeds/i);
  const health = await (await get("/api/health")).json();
  assert.partialDeepStrictEqual(health, { mode: "mock-local", ready: true, awsConnected: false, teeConnected: false });
  assert.deepEqual(await (await get("/api/access")).json(), access);
  const feeds = await (await get("/api/feeds")).json();
  assert.ok(Array.isArray(feeds) && feeds.length > 0);
  const latest = await (await get(`/api/feeds/${feeds[0].policyHash}/latest`)).json();
  assert.ok(latest && typeof latest === "object");
  assert.deepEqual(Object.keys(latest).sort(), ["observedAtMs", "payload"]);
  assert.partialDeepStrictEqual(await (await get("/api/feeds/bad/latest", 400)).json(), { error: { code: "INVALID_REQUEST" } });
  assert.partialDeepStrictEqual(await (await get("/api/missing", 404)).json(), { error: { code: "NOT_FOUND" } });
  await get("/missing", 404);
  console.log("Local Worker passed asset, SSR, health, access, public feed and error checks.");
} finally {
  await worker.stop();
}
