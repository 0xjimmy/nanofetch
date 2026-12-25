import { test } from "bun:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { railZones } from "../src/ui/sections.ts";
import { createMemoryGatewayStore, exampleObservation, examplePolicy, seededFeeds } from "../src/cloudflare/store.ts";
import { handleApiRequest } from "../src/routes/api/index.ts";
import { areaHeights, priceCandles } from "../src/routes/feeds/series.ts";
import { feedSamples, loadHistory } from "../src/routes/feeds/data.ts";
import { createNanoFetchClient } from "@nanofetch/sdk";
import { changeEndpoint, customTemplate, mockPolicy, previewTarget, trackedFeed, validateDraft, type Template } from "../src/routes/playground/draft.ts";
import { requestReceipts } from "../src/routes/playground/page.tsx";

const root = join(import.meta.dirname, "..");

test("The service uses native Preact imports and Signals instead of useState", async () => {
  const forbidden = /(?:\bfrom\s*|\b(?:import|require)\s*\(?\s*)["'](?:react|react-dom|preact\/compat)(?:\/|["'])/;
  for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (/^(dist|node_modules|\.wrangler)\//.test(file) || !/\.[cm]?[tj]sx?$/.test(file)) continue;
    const text = readFileSync(join(root, file), "utf8");
    assert.doesNotMatch(text, forbidden, file);
    if (/^src\/(?:routes\/|ui\/layout\.tsx$|ui\/components\/feed-picker\.tsx$)/.test(file)) {
      assert.doesNotMatch(text, /\buseState\b/, file);
    }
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
  assert.match(body, /nanofetch\.dev · Sample data/);
  return body;
}

test("all six routes render HTML with shared navigation and page content", async () => {
  for (const [path, heading] of [
    ["/", "What data does your app need?"], ["/feeds", "Curated Feeds"],
    ["/feeds/" + policyHash, "BTC/USD"], ["/playground", "Build and verify an observation"],
    ["/docs", "Quickstart"], ["/status", "Service status"],
  ] as const) {
    const body = await page(path);
    assert.ok(body.includes(heading), path);
    assert.match(body, /href="\/playground"/);
    if (path === "/feeds") {
      assert.doesNotMatch(body, />0x[a-f0-9]{64}</);
    }
    assert.match(body, /data-theme-init/);
    assert.match(body, /data-island="theme"/);
    assert.ok(body.includes(manifest.assets.client));
    const rules = body.match(/<script type="speculationrules" data-hover="true">(.*?)<\/script>/)?.[1];
    assert.ok(rules, path);
    const { prefetch, prerender } = JSON.parse(rules);
    assert.equal(prefetch[0].eagerness, "moderate");
    assert.deepEqual(prerender, [{ where: prefetch[0].where, eagerness: "conservative" }]);
    assert.match(prefetch[0].where.selector_matches, /data-private/);
    assert.doesNotMatch(prefetch[0].where.selector_matches, /\?url=|\/api\/|\/admin/);
    assert.equal(body.match(/rel="preload"[^>]*as="font"[^>]*crossorigin="anonymous"/g)?.length, 2);
    assert.match(body, /<header[^>]*><div class="nav-frame /);
    assert.match(body, /<div class="page-frame /);
    assert.match(body, /class="section-rail"/);
    assert.doesNotMatch(body, />(?:NF|v1)<\/span>/);
    assert.match(body, /aria-label="NanoFetch home"[^>]*>.*?nanofetch_<\/a>/s);
    assert.match(body, /<header [^>]*>.*?>Open Builder<\/a>/s);
    assert.doesNotMatch(body, /feed-examples/);
    if (path === "/" || path === "/feeds") {
      assert.doesNotMatch(body, />Action<\/th>/);
      assert.match(body, /aria-label="Actions"><\/th>/);
      const row = body.match(/<tr[^>]*feed-row[^>]*>.*?<\/tr>/s)?.[0];
      assert.ok(row);
      assert.match(row, /href="\/feeds\/0x/);
      assert.match(row, /href="\/playground\?policyHash=/);
    }
    const toggle = body.match(/<button[^>]*aria-label="Switch light or dark theme"[^>]*>.*?<\/button>/s)?.[0];
    assert.ok(toggle);
    assert.match(toggle, /data-variant="ghost"/);
    assert.match(toggle, /data-size="icon"/);
    assert.doesNotMatch(toggle, />(Light|Dark)</);
  }
});

test("only public pages can reuse a prefetched response", async () => {
  assert.equal(manifest.staticMaxAge, 30);
  const css = await Bun.file(join(dist, "public", manifest.assets.style)).text();
  assert.doesNotMatch(css, /data:font\/woff2/);
  for (const file of ["index.html", "docs/index.html"]) {
    const body = await Bun.file(join(dist, "public", file)).text();
    assert.match(body, /type="speculationrules" data-hover/);
    for (const [, font] of body.matchAll(/rel="preload" href="(\/fonts\/[^"]+\.woff2)"/g)) {
      assert.ok(font && css.includes(font) && await Bun.file(join(dist, "public", font)).exists());
    }
  }
  for (const path of ["/feeds", "/feeds/" + policyHash + "?range=7D&chart=candlestick", "/playground?policyHash=" + policyHash, "/status"]) {
    const response = await app.fetch(new Request("https://local.test" + path));
    assert.equal(response.headers.get("cache-control"), "public, max-age=5", path);
    assert.match(response.headers.get("cdn-cache-control") ?? "", /max-age=0/);
  }
  for (const [path, headers] of [
    ["/playground?url=https://example.test", {}], ["/feeds?q=private", {}],
    ["/feeds", { cookie: "session=test" }], ["/status", { authorization: "test" }], ["/missing", {}],
  ] as const) {
    const response = await app.fetch(new Request("https://local.test" + path, { headers }));
    assert.equal(response.headers.get("cache-control"), "private, no-store", path);
  }
});

test("feed plots preserve zero, skip duplicate times, and leave gaps between observations", () => {
  const row = (observedAtMs: number, price: number) => ({
    observedAtMs, payload: "0x" + (price * 1e8).toString(16).padStart(64, "0") + "1".padStart(64, "0"),
  });
  const rows = [row(40_000, 7), row(40_000, 6), row(20_000, 0), row(10_000, 1)];
  assert.deepEqual(feedSamples(rows, 10), [
    { time: 10_000, value: 1 }, { time: 20_000, value: 0 },
    { time: 30_000, value: null }, { time: 40_000, value: 7 },
  ]);
  assert.deepEqual(feedSamples([], 10), []);
});

test("sparkline heights preserve small changes, gaps and flat prices", () => {
  const samples = [10_000, null, 10_001, 10_002].map((value, time) => ({ time, value }));
  assert.deepEqual(areaHeights(samples), [0.15, null, 0.65, 1.15]);
  assert.deepEqual(areaHeights([{ time: 1, value: 0 }, { time: 2, value: 0 }]), [1, 1]);
});

test("candles use UTC intervals and only the observed open, high, low and close", () => {
  assert.deepEqual(priceCandles([
    { time: 1, value: 4 }, { time: 10_000, value: 9 }, { time: 20_000, value: 0 },
    { time: 59_999, value: 3 }, { time: 60_000, value: 5 }, { time: 120_000, value: null },
    { time: 180_001, value: 7 }, { time: 190_000, value: 6 },
  ], 1), [[0, 4, 9, 0, 3], [60_000, 5, 5, 5, 5], [180_000, 7, 7, 6, 6]]);
  assert.deepEqual(priceCandles([], 5), []);
});

test("range controls are buttons and only price feeds offer candlesticks", async () => {
  for (const { feed } of await seededFeeds()) {
    const detail = await page("/feeds/" + feed.policyHash + "?chart=candlestick&range=7D");
    if (feed.category === "Weather" || feed.category === "Other") {
      assert.doesNotMatch(detail, /aria-label="Chart type"|chart=candlestick/);
      assert.match(detail, /<linearGradient/);
    } else {
      assert.match(detail, /aria-pressed="true"[^>]*>Candlestick<\/button>/);
      assert.match(detail, /data-slot="toggle-group-item"[^>]*aria-pressed="false"[^>]*>1H<\/button>/);
      assert.doesNotMatch(detail, /href="\?range=|href="#history"/);
      assert.match(detail, /aria-valuetext="[^"]+ O [^"]+ · H [^"]+ · L [^"]+ · C /);
      assert.match(detail, /\dm candles/);
    }
  }
});

test("feed details show public history and link to the selected policy", async () => {
  const feed = (await seededFeeds())[1]!.feed;
  const detail = await page("/feeds/" + feed.policyHash);
  assert.ok(detail.includes("/playground?policyHash=" + feed.policyHash));
  assert.match(detail, /data-slot="avatar"/);
  assert.match(detail, /data-island="history"/);
  assert.match(detail, /data-slot="chart-surface"/);
  assert.match(detail, /data-slot="layer-plot"/);
  assert.match(detail, /role="slider"/);
  assert.match(detail, /aria-label="Chart type"/);
  assert.match(detail, /<linearGradient/);
  assert.match(detail, /aria-pressed="true"[^>]*>Line<\/button>/);
  assert.match(detail, /data-slot="copy-button" data-variant="outline" data-size="default"/);
  assert.match(detail, /data-slot="dialog-trigger" data-variant="outline" data-size="default"/);
  assert.match(detail, /aria-haspopup="dialog" aria-expanded="false">View policy/);
  assert.match(detail, /<dialog .*?aria-label="Feed policy"/s);
  for (const tab of ["Call", "Policy", "Output schema"]) assert.ok(detail.includes(">" + tab + "</button>"));
  assert.doesNotMatch(detail, /href="#policy"/);
  assert.match(detail, /aria-label="Observation pages"/);
  assert.match(detail, /Page 1 of 5/);
  assert.equal(detail.match(/Observation details for /g)?.length, 10);
  assert.doesNotMatch(detail, /chart-placeholder/);
  assert.match(detail, /Public values are unsigned/);
  assert.doesNotMatch(detail, /"signature"|registrationProof/);
  const playground = await page("/playground?policyHash=" + feed.policyHash);
  assert.ok(playground.includes(verifier));
  assert.match(playground, /id="url"[^>]*value="https:\/\/oracle.example\/price\?asset=ETH"/);
  assert.match(playground, /Output preview/);
  assert.match(playground, /Expression for price/);
  assert.match(playground, /Policy JSON/);
  assert.equal(playground.match(/data-slot="select-trigger"/g)?.length, 2);
  assert.doesNotMatch(playground, /<select\b|<option\b/);
  assert.match(playground, /id="builder-next"/);
});

test("missing pages and untracked hashes return HTML 404", async () => {
  for (const path of ["/does-not-exist", "/feeds/0x" + "00".repeat(32), "/feeds/invalid"]) {
    assert.match(await page(path, 404), /Page not found/);
  }
});

const docsPaths = ["/docs", "/docs/payments", "/docs/policy", "/docs/schemas", "/docs/history", "/docs/deployments", "/docs/self-hosting"];

test("each static chapter has matching outline and rail links and one current chapter", async () => {
  assert.deepEqual(manifest.pages.map((item: { path: string }) => item.path), ["/", ...docsPaths].sort());
  for (const path of docsPaths) {
    const body = await Bun.file(join(dist, "public", path, "index.html")).text();
    const nav = (name: string) => {
      const match = body.match(new RegExp('<nav [^>]*aria-label="' + name + '"[^>]*>(.*?)</nav>', "s"));
      assert.ok(match?.[1], name);
      return match[1];
    };
    const links = (name: string) => [...nav(name).matchAll(/href="([^"]+)"/g)].map(match => match[1]!);
    assert.deepEqual(links("Chapters"), docsPaths);
    assert.equal(nav("Chapters").match(/aria-current="page"/g)?.length, 1);
    assert.ok(nav("Chapters").includes('href="' + path + '" aria-current="page"'));
    assert.deepEqual(links("Page sections"), links("On this page"));
    const chapterNumber = docsPaths.indexOf(path) + 1;
    assert.ok(nav("Page sections").includes(">" + chapterNumber + ".1</a>"), path);
    for (const href of links("Page sections")) assert.ok(body.includes('id="' + href.slice(1) + '"'));
    assert.deepEqual(body.match(/data-island="[^"]+"/g), ['data-island="theme"']);
  }
  await page("/docs/unknown", 404);
});

test("rail tags follow section offsets and push adjacent columns off together", () => {
  assert.deepEqual(railZones([56, 160, 160, 520], 820, 34), [
    { top: 56, height: 104, offset: 0 },
    { top: 160, height: 326, offset: 0 },
    { top: 194, height: 326, offset: 34 },
    { top: 520, height: 300, offset: 0 },
  ]);
  assert.deepEqual(railZones([56, 160, 410], 820, 34).map(zone => zone.top), [56, 160, 410]);
});

test("page transitions follow the site and chapter order and skip reduced motion", async () => {
  const script = (await page("/")).match(/<script data-navigation="true">(.*?)<\/script>/s)?.[1];
  assert.ok(script);
  const order = ["/", "/feeds", "/playground", ...docsPaths, "/status"];
  function direction(from: string, to: string, reduced = false) {
    const dataset: Record<string, string> = {};
    const window = { onpagereveal: null, navigation: { activation: { from: { url: "https://local.test" + from } } } };
    const transition = { finished: Promise.resolve(), skipTransition() { dataset.slide = "skipped"; } };
    runInNewContext(script!, {
      window, URL, location: new URL(to, "https://local.test"), document: { documentElement: { dataset } },
      matchMedia: () => ({ matches: reduced }),
      addEventListener(name: string, callback: (event: { viewTransition: typeof transition }) => void) {
        if (name === "pagereveal") callback({ viewTransition: transition });
      },
    });
    return { direction: dataset.slide, article: "chapter" in dataset };
  }
  for (let i = 1; i < order.length; i++) {
    const article = docsPaths.includes(order[i - 1]!) && docsPaths.includes(order[i]!);
    assert.deepEqual(direction(order[i - 1]!, order[i]!), { direction: "forward", article });
    assert.deepEqual(direction(order[i]!, order[i - 1]!), { direction: "backward", article });
  }
  assert.equal(direction("/docs", "/feeds", true).direction, "skipped");
  assert.equal(direction("/docs", "/docs/history", true).direction, "skipped");
  assert.equal(direction("/feeds", "/feeds?view=grid").direction, "skipped");
  assert.equal(direction("/feeds", "/feeds/" + policyHash).direction, "skipped");
  assert.equal(direction("/feeds/" + policyHash, "/feeds").direction, "skipped");
  assert.equal(direction("/feeds/" + policyHash, "/playground").direction, "forward");
});

test("docs hydrate only the theme switch and the verifier is unsplit", async () => {
  const docs = await Bun.file(join(dist, "public/docs/index.html")).text();
  for (const body of [docs, await page("/docs")]) {
    assert.deepEqual(body.match(/data-island="[^"]+"/g), ['data-island="theme"']);
    assert.ok(body.indexOf("data-theme-init") >= 0 && body.indexOf("data-theme-init") < body.indexOf('rel="stylesheet"'));
    assert.ok(body.includes(manifest.assets.client));
    assert.match(body, /<details/);
  }
  assert.match(verifier, /^\/assets\/verifier\.worker-.*\.js$/);
  assert.deepEqual(manifest.files.find((file: { path: string }) => file.path === verifier).imports, []);
  assert.ok(await Bun.file(join(dist, "public", verifier)).exists());
});

test("the playground checks live and paid history receipts and rejects the example", async () => {
  const store = await createMemoryGatewayStore();
  const access: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const response = await handleApiRequest(request, store);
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
  const store = await createMemoryGatewayStore(() => Date.now() - 2 * 86_400_000);
  store.feeds = [{ ...store.feeds[0]!, label: "Remote feed" }];
  store.health = { ...store.health, mode: "live", deployment: "remote-test" };
  const visited = new Set<string>();
  const gateway = (request: Request) => {
    assert.equal(request.redirect, "manual");
    visited.add(new URL(request.url).pathname);
    return handleApiRequest(request, store);
  };
  for (const path of ["/feeds", "/feeds/" + policyHash, "/feeds/" + policyHash + "?range=7D", "/playground", "/status"]) {
    const response = await app.fetch(new Request("https://local.test" + path), { gateway, remote: true });
    assert.equal(response.status, 200, path);
    const body = await response.text();
    assert.match(body, path === "/status" ? /remote-test/ : /Remote feed/);
    if (path === "/feeds/" + policyHash) {
      assert.match(body, /No saved observations in this range/);
      assert.match(body, /Observed<\/dt><dd><time/);
      assert.doesNotMatch(body, /data-slot="code-block-file-type"[^>]*>TXT</);
    }
    if (path.endsWith("?range=7D")) {
      assert.match(body, /data-slot="layer-plot"/);
      assert.match(body, /aria-pressed="true"[^>]*>7D<\/button>/);
    }
    assert.doesNotMatch(body, /Sample data|ETH\/USD|nitro-local-mock/);
  }
  for (const route of ["health", "feeds", "policies/" + policyHash, "feeds/" + policyHash + "/latest", "feeds/" + policyHash + "/history"]) {
    assert.ok(visited.has("/api/" + route), route);
  }
});

test("older public observations use the same time window and cursor after new readings arrive", async () => {
  let now = Date.now() - 900_000;
  const store = await createMemoryGatewayStore(() => now);
  for (let i = 0; i < 70; i++) {
    now += 11_000;
    store.tick();
  }
  const api = createNanoFetchClient({
    baseUrl: "https://local.test",
    requestFetch: (url, init) => handleApiRequest(new Request(url, init), store),
  });
  const first = await loadHistory(api, policyHash, "1H");
  assert.equal(first.query.to - first.query.from, 3_600_000);
  assert.equal(first.items.length, 100);
  assert.ok(first.nextCursor);
  now += 11_000;
  store.tick();
  const older = await api.getFeedHistory(policyHash, { ...first.query, cursor: first.nextCursor });
  assert.equal(older.items.length, 18);
  assert.equal(older.nextCursor, null);
  assert.ok(older.items[0]!.observedAtMs < first.items.at(-1)!.observedAtMs);
});

test("charts handle an empty feed and mark partial history pages", async () => {
  const store = await createMemoryGatewayStore();
  store.feeds = [store.feeds[0]!];
  const history = store.history;
  const gateway = (request: Request) => handleApiRequest(request, store);
  async function render(path: string) {
    const response = await app.fetch(new Request("https://local.test" + path), { gateway, remote: true });
    assert.equal(response.status, 200);
    return response.text();
  }
  store.history = query => ({ items: history(query)!.items.slice(0, 2), nextCursor: "more" });
  const detail = await render("/feeds/" + policyHash + "?range=bad");
  assert.match(detail, /Latest 2 observations/);
  assert.match(detail, /aria-pressed="true"[^>]*>24H<\/button>/);
  store.history = () => ({ items: [], nextCursor: null });
  store.latest = () => undefined;
  const grid = await render("/feeds?view=grid");
  assert.match(grid, /No observations/);
  assert.doesNotMatch(grid, /data-slot="sparkline"/);
  const empty = await render("/feeds/" + policyHash);
  assert.match(empty, /No saved observations in this range/);
  assert.doesNotMatch(empty, /data-slot="layer-plot"|chart-placeholder/);
});

test("remote pages return 503 when the gateway fails or returns invalid data", async () => {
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
      assert.doesNotMatch(body, /Sample data|BTC\/USD|nitro-local-mock/);
    }
  }
});

test("page sections have targets and use a transparent inline NF-04 mark", async () => {
  for (const path of ["/", ...docsPaths, "/feeds", "/feeds/" + policyHash, "/playground", "/status"]) {
    const body = await page(path);
    assert.match(body, /nf04-icon-light\.svg/);
    assert.match(body, /nf04-icon-dark\.svg/);
    assert.match(body, /<header[^>]*><div class="nav-frame /);
    assert.match(body, /<div class="page-frame /);
    assert.match(body, /class="section-rail"/);
    assert.match(body, /aria-label="NanoFetch home"/);
    assert.doesNotMatch(body, /<img[^>]*nf04-/);
    const marks = body.match(/<svg viewBox="0 0 11 11"[^>]*>.*?<\/svg>/gs) ?? [];
    assert.equal(marks.length, 2);
    for (const mark of marks) {
      assert.match(mark, /text-secondary-foreground/);
      assert.match(mark, /fill="currentColor"/);
      assert.doesNotMatch(mark, /<rect/);
    }
    assert.ok(body.includes('src="' + manifest.assets.rail + '" blocking="render"'));
    if (path === "/playground" || path === "/status") {
      assert.doesNotMatch(body, /aria-label="Page sections"|class="rail-zone"/);
    } else {
      assert.match(body, /aria-label="Page sections"/);
    }
    if (path === "/feeds") assert.doesNotMatch(body, /href="#filters"/);
    for (const [, id] of body.matchAll(/href="#([^"]+)"/g)) {
      assert.ok(body.includes('id="' + id + '"'), path + " has no target for #" + id);
    }
  }
  const home = await page("/");
  assert.equal(home.match(/>Use feed<\/a>/g)?.length, 6);
  assert.match(home, /data-island="search"/);
  assert.match(home, /data-slot="combobox"/);
  assert.match(home, /1,234\.50 ETH/);
  assert.match(home, /Curated feeds/);
  const docs = await page("/docs");
  assert.match(docs, /Verify your first feed/);
  assert.match(docs, /aria-label="On this page"/);
  assert.match(docs, /Stale result warning/);
});

test("the prerendered Alpine landing page has five linked sections and local artwork", async () => {
  const home = await Bun.file(join(dist, "public/index.html")).text();
  assert.match(home, /data-style="nanofetch"/);
  assert.deepEqual(home.match(/data-island="[^"]+"/g), ['data-island="theme"', 'data-island="search"']);
  for (const id of ["hero", "catalog", "custom-feeds", "verification", "self-hosting"]) {
    assert.ok(home.includes('href="#' + id + '"'));
    assert.ok(home.includes('<section id="' + id + '"'));
  }
  assert.match(home, /aria-keyshortcuts="\/"/);
  assert.match(home, /aria-label="Categories"/);
  assert.match(home, /<mark[^>]*>[^<]*volume[^<]*1234\.50/);
  assert.match(home, /<figcaption[^>]*>.*Verification pipeline/s);
  assert.doesNotMatch(home, /fonts\.googleapis\.com|fonts\.gstatic\.com/);
  assert.match(home, /src="\/mountains\.svg"[^>]+draggable="false"[^>]+pointer-events-none[^>]+select-none/);
  assert.equal(home.match(/horizon-texture/g)?.length, 3);
  assert.doesNotMatch(home, /dither_horizon_texture\.jpg/);
  const mountains = await Bun.file(join(dist, "public/mountains.svg")).text();
  assert.match(mountains, /shape-rendering="crispEdges"/);
  assert.doesNotMatch(mountains, /<svg\b[^>]*viewBox=/);
  assert.equal(mountains.match(/patternUnits="userSpaceOnUse"/g)?.length, 3);
  assert.equal(mountains.match(/clipPathUnits="objectBoundingBox"/g)?.length, 3);
});

test("the feed catalog applies filters and view selection before hydration", async () => {
  const eth = (await seededFeeds()).find(item => item.feed.label === "ETH/USD")!.feed;
  for (const view of ["list", "grid"]) {
    const body = await page("/feeds?q=eth&category=Crypto&view=" + view);
    assert.match(body, /data-slot="combobox"/);
    assert.doesNotMatch(body, /feed-examples/);
    const results = body.slice(body.indexOf('id="results"'));
    assert.ok(results.includes("/feeds/" + eth.policyHash));
    assert.ok(results.includes("/playground?policyHash=" + eth.policyHash));
    assert.doesNotMatch(results, /BTC\/USD/);
    assert.match(results, view === "grid" ? /data-slot="card"/ : /data-slot="table"/);
    assert.match(results, /data-slot="avatar"/);
    assert.match(results, /data-slot="sparkline"[^>]*><g><polygon/);
    assert.match(body, /id="feed-trend-fill"/);
    assert.match(results, /data-slot="inspectable-sparkline"/);
    assert.doesNotMatch(results, />0x[a-f0-9]{64}</);
    assert.match(results, /<strong[^>]*>[^<]+<\/strong>.*?<time /s);
    assert.match(results, /viewBox="0 0 64 64"/);
    assert.match(results, /fill="url\(#nf-dense\)"/);
    assert.doesNotMatch(results, /chart-placeholder/);
    assert.match(body, /Preview · Sample data/);
  }
  assert.match(await page("/feeds?q=ETH&category=Weather"), /No feeds match/);
});

test("the builder accepts a custom endpoint and keeps the volume sample separate from a paid receipt", async () => {
  const home = await page("/");
  const link = home.match(/href="(\/playground\?url=[^"]+stats)"/)?.[1];
  assert.ok(link);
  const volume = await page(link);
  assert.match(volume, /data-slot="stepper"/);
  assert.equal(volume.match(/data-state="upcoming"/g)?.length, 2);
  assert.match(volume, /Output preview/);
  assert.match(volume, /\$\.volume/);
  assert.match(volume, /1234\.50/);
  assert.match(volume, /<span[^>]*>ETH<\/span>/);
  assert.doesNotMatch(volume, /Mock live verified/);
  assert.match(await page("/playground?custom=1"), /Public HTTPS URL/);
  assert.match(await page("/playground?url=http%3A%2F%2Fexample.com"), /Enter an HTTPS URL without credentials/);
  await page("/playground?policyHash=invalid", 404);
});

test("choose uses the shared feed picker and a separate custom action", async () => {
  const builder = await page("/playground");
  assert.match(builder, /data-slot="combobox"/);
  assert.match(builder, /Custom API/);
  assert.doesNotMatch(builder, /Sample catalog|Feed receipt|sm:max-w-lg/);
  assert.equal(builder.match(/data-state="upcoming"/g)?.length, 3);
});

test("editing a catalog policy detaches its ID and preserves the original template", async () => {
  const { feed, policy } = (await seededFeeds())[1]!;
  const template: Template = { kind: "feed", feed, policy, latest: null };
  assert.equal(trackedFeed(template, policy), feed);
  const changed = { ...policy, transport: { ...policy.transport, url: "https://example.test/price" } };
  assert.equal(trackedFeed(template, changed), undefined);
  assert.equal(mockPolicy(changed), null);
  assert.equal(validateDraft(changed), undefined);
  assert.equal(trackedFeed(template, template.policy), feed);
  const edited = { ...policy, program: { ...policy.program, requires: [] } };
  assert.equal(trackedFeed(template, edited), undefined);
  assert.equal(previewTarget(template, edited), undefined);
  assert.equal(mockPolicy(edited), null);
  assert.ok(validateDraft(customTemplate("https://foo@example.test").policy));
  assert.ok(mockPolicy(customTemplate(examplePolicy.transport.url).policy));
});

test("typing a known sample URL selects its target and keeps manual edits", () => {
  const template = customTemplate("");
  let draft = template.policy;
  for (const char of "https://api.exchange.coinbase.com/products/ETH-USD/stats") {
    draft = changeEndpoint(template, draft, draft.transport.url + char);
  }
  assert.equal(previewTarget(template, draft)?.path, "$.volume");
  const edited = { ...draft, program: { ...draft.program, bindings: { value: "$.last" } } };
  assert.equal(changeEndpoint(template, edited, "https://example.test").program, edited.program);
});
