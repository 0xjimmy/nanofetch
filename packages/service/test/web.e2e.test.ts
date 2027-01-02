import { test } from "bun:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { decodeAbi, evaluatePolicy, hashPolicy, parsePolicy, type Hash } from "@nanofetch/sdk";
import { catalog } from "../src/catalog.ts";
import { bindings, ensureBuild, origin } from "./bindings.ts";

const root = join(import.meta.dir, "..");
const dist = join(root, "dist");
const simulation = /Mock local|Authorize simulation|localPayment|NANOFETCH_SIMULATE|mockSignature/;

test("production pages report an empty archive, an unconfigured collector and gateway outages", async () => {
  await ensureBuild();
  const { default: app } = await import("../dist/server/index.js");
  await using service = await bindings();
  const env = { gateway: service.gateway, remote: false };
  const hash = await hashPolicy(catalog[0]!.policy);
  const { assets } = await Bun.file(join(dist, "manifest.json")).json();

  async function page(path: string, status = 200) {
    const response = await app.fetch(new Request(origin + path), status === 503 ? { unavailable: true } : env);
    assert.equal(response.status, status, path);
    assert.equal(response.headers.get("content-type")?.split(";")[0], "text/html", path);
    const body = await response.text();
    assert.doesNotMatch(body, simulation, path);
    assert.ok(body.includes(assets.client) && body.includes(assets.style), path);
    const docs = path === "/docs" || path.startsWith("/docs/");
    assert.equal(body.includes("@view-transition"), docs, path);
    assert.equal(body.includes("data-navigation"), docs, path);
    if (path === "/playground") assert.ok(assets.verifier && body.includes(assets.verifier));
    return body;
  }

  for (const [path, message] of Object.entries({
    "/": "What data does your app need?",
    "/feeds": "No observations",
    ["/feeds/" + hash]: "No observations yet",
    "/playground": "Choose a feed",
    "/docs": "Quickstart",
    "/docs/payments": "Pay for a request",
    "/status": "Collector unconfigured",
  })) {
    const body = await page(path);
    assert.ok(body.includes(message), path);
    if (path === "/feeds" || path.startsWith("/feeds/") || path === "/status" || path === "/playground") {
      const response = await app.fetch(new Request(origin + path), env);
      assert.equal(response.headers.get("Cache-Control"), "public, max-age=5", path);
      assert.match(response.headers.get("CDN-Cache-Control") ?? "", /max-age=15/);
      const cached = await app.fetch(new Request(origin + path, { headers: { Cookie: "__cf_bm=test" } }), env);
      assert.equal(cached.headers.get("Cache-Control"), "public, max-age=5", path);
      const privatePage = await app.fetch(new Request(origin + path, { headers: { Cookie: "session=abc" } }), env);
      assert.equal(privatePage.headers.get("Cache-Control"), "private, no-store", path);
    }
  }
  assert.ok((await page("/unknown", 404)).includes("Page not found"));
  for (const path of ["/feeds", "/status"]) {
    assert.ok((await page(path, 503)).includes("Gateway unavailable"), path);
  }
}, 20_000);

test("production assets exist and contain no payment simulation", async () => {
  await ensureBuild();
  const manifest = await Bun.file(join(dist, "manifest.json")).json();
  const paths = new Set<string>(["index.html", "docs/index.html"]);
  for (const asset of ["client", "style", "rail", "verifier"]) paths.add(manifest.assets[asset]);
  for (const { path, imports } of manifest.files) {
    paths.add(path);
    for (const dependency of imports) paths.add(dependency);
  }
  for (const path of paths) {
    const file = Bun.file(join(dist, "public", path));
    assert.ok(file.size > 0, path);
    const text = await file.text();
    assert.doesNotMatch(text, simulation, path);
    if (path === manifest.assets.style) assert.doesNotMatch(text, /@view-transition/);
  }
});

test("service source uses native Preact and routes use signals", async () => {
  const source = join(root, "src");
  const forbidden = /(?:\bfrom\s*|\b(?:import|require)\s*\(?\s*)["'](?:react|react-dom|preact\/compat)(?:\/|["'])/;
  for await (const file of new Bun.Glob("**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}").scan(source)) {
    const text = await Bun.file(join(source, file)).text();
    assert.doesNotMatch(text, forbidden, file);
    assert.doesNotMatch(text, /localPayment|mockSignature/, file);
    if (file.startsWith("routes/") || file === "ui/layout.tsx" || file === "ui/components/feed-picker.tsx") {
      assert.doesNotMatch(text, /\buseState\b/, file);
    }
  }
});

test("each catalog policy hashes consistently and its sample decodes to the evaluated values", async () => {
  const hashes = new Set<Hash>();
  for (const { policy, symbol, example } of catalog) {
    const parsed = parsePolicy(JSON.stringify(policy));
    assert.deepEqual(parsed, policy, symbol);
    const hash = await hashPolicy(parsed);
    assert.equal(hash, await hashPolicy(policy), symbol);
    hashes.add(hash);
    // The time guards in the catalog samples use this observation time.
    const { payload, values } = evaluatePolicy(parsed, JSON.stringify(example), 1_800_000_000_000);
    assert.deepEqual(decodeAbi(parsed.program.outputs, payload), values, symbol);
  }
  assert.equal(hashes.size, catalog.length);
});
