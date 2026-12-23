import { Hono, type Context } from "hono";
import type { ComponentChildren } from "preact";
import type { entries } from "../../build";
import type { AssetMap } from "../../lib/preact/build";
import { html, island, IslandClicks, page } from "../../lib/preact/server";
import { ThemeScript } from "@/components/theme";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { handleGatewayRequest } from "@/gateway/router";
import { createMemoryGatewayStore, type GatewayStore } from "@/gateway/store";
import { createNanoFetchClient } from "@/sdk";
import { ThemeSwitch } from "./controls";
import { Home, Docs } from "./static";
import { FeedDetail } from "./detail";
import Feeds from "./feeds";
import Playground from "./playground";
import Status from "./status";

const Theme = island("theme", ThemeSwitch);
const Catalog = island("feeds", Feeds);
const Builder = island("playground", Playground);
const Health = island("status", Status);
const links = ["Feeds", "Playground", "Docs", "Status"];

function Navigation({ active }: { active: string }) {
  return <nav class="flex gap-4 text-sm sm:gap-6">{links.map(label =>
    <a key={label} href={"/" + label.toLowerCase()} aria-current={active === label ? "page" : undefined}
      class="text-muted-foreground hover:text-foreground aria-current:font-semibold aria-current:text-foreground">{label}</a>)}</nav>;
}

function Layout({ active, children }: { active: string; children: ComponentChildren }) {
  return <div class="flex min-h-screen flex-col">
    <header class="border-b">
      <div class="shell flex flex-wrap items-center gap-x-5 gap-y-3 py-4">
        <a href="/" class="font-mono text-xl font-bold tracking-tight">nanofetch<span class="text-amber-600">_</span></a>
        <div class="order-last w-full md:order-none md:w-auto"><Navigation active={active} /></div>
        <div class="ml-auto flex items-center gap-2">
          <Badge variant="secondary" class="hidden lg:inline-flex">V1 preview · Mock local</Badge>
          {active !== "Docs" && <Theme props={{}} />}
          <Button size="sm" asChild><a href="/feeds">Try a feed</a></Button>
        </div>
      </div>
    </header>
    <main class="shell flex-1">{children}</main>
    <footer class="border-t"><div class="shell flex flex-wrap justify-between gap-5 py-7">
      <span class="muted">nanofetch.dev · V1 preview · Mock local gateway</span><Navigation active={active} />
    </div></footer>
  </div>;
}

type Env = { Bindings: { store?: GatewayStore | Promise<GatewayStore>; unavailable?: boolean; mode?: string } };

function unavailableHealth(mode = "unconfigured") {
  return {
    ok: false,
    ready: false,
    mode,
    deployment: "unavailable",
    bindings: { d1: "unavailable", r2: "unavailable", poolCoordinator: "unavailable", cron: "unavailable" },
    collector: "disconnected",
    awsConnected: false,
    teeConnected: false,
  };
}

export default function createApp(assets: AssetMap<typeof entries>) {
  const app = new Hono<Env>();
  const options = (title: string) => ({
    title: title + " · NanoFetch", styles: [assets.style],
    head: <><ThemeScript /><IslandClicks /></>, script: assets.client,
  });
  const serviceUnavailable = (c: Context<Env>, active: string, title: string) => {
    c.status(503);
    return html(c, <Layout active={active}><section class="section">
      <p class="eyebrow">503 // Unavailable</p><h1>Gateway unavailable</h1>
      <p class="muted">This Worker is not running in mock-local mode and has no live backend configured yet.</p>
      <Button asChild><a href="/status">Inspect service status</a></Button>
    </section></Layout>, options(title));
  };
  // Build and standalone Fetch tests have no local gateway binding.
  let fixtures: Promise<GatewayStore> | undefined;
  const gateway = (env?: Env["Bindings"]) => env?.store ?? (fixtures ??= createMemoryGatewayStore());

  app.get("/", page({ ...options("Home"), prerender: true }, async () =>
    <Layout active="Home"><Home feeds={(await gateway()).feeds} /></Layout>));
  app.get("/docs", page({ title: "Quickstart · NanoFetch", styles: [assets.style], prerender: true }, () =>
    <Layout active="Docs"><Docs /></Layout>));
  app.get("/feeds", async c => {
    if (c.env?.unavailable) return serviceUnavailable(c, "Feeds", "Feed collections");
    const store = await gateway(c.env);
    const initial = store.feeds.map(feed => {
      const row = store.latest(feed.policyHash);
      return row ? { feed, latest: { payload: row.payload, observedAtMs: row.observedAtMs } } : { feed };
    });
    return html(c, <Layout active="Feeds"><Catalog props={{ initial, query: c.req.query("q") ?? "" }} /></Layout>, options("Feed collections"));
  });
  app.get("/feeds/:policyHash", async c => {
    if (c.env?.unavailable) return serviceUnavailable(c, "Feeds", "Feed details");
    const store = await gateway(c.env);
    const hash = c.req.param("policyHash");
    const feed = store.feeds.find(item => item.policyHash === hash);
    if (!feed) return c.notFound();
    const api = createNanoFetchClient({
      baseUrl: c.req.url,
      requestFetch: (url, init) => handleGatewayRequest(new Request(url, init), { store }),
    });
    const [policy, history] = await Promise.all([
      api.getPolicy(feed.policyHash), api.getFeedHistory(feed.policyHash, { from: 1, to: Date.now() + 1, limit: 24 }),
    ]);
    return html(c, <Layout active="Feeds"><FeedDetail feed={feed} policy={policy} rows={history.items} /></Layout>, options("Feed details"));
  });
  app.get("/playground", async c => {
    if (c.env?.unavailable) return serviceUnavailable(c, "Playground", "Playground");
    const store = await gateway(c.env);
    const selected = c.req.query("policyHash");
    const chosen = store.feeds.find(feed => feed.policyHash === selected) ?? store.feeds[0];
    if (!chosen) return c.notFound();
    return html(c, <Layout active="Playground"><Builder props={{
      feeds: store.feeds, initialHash: chosen.policyHash, customUrl: c.req.query("url") ?? "",
      verifierUrl: assets.verifier, cutoff: Date.now() - 30_000,
    }} /></Layout>, options("Playground"));
  });
  app.get("/status", async c => {
    if (c.env?.unavailable) {
      c.status(503);
      return html(c, <Layout active="Status"><Health props={{ health: unavailableHealth(c.env.mode), count: 0 }} /></Layout>, options("Status"));
    }
    const store = await gateway(c.env);
    return html(c, <Layout active="Status"><Health props={{ health: store.health, count: store.feeds.length }} /></Layout>, options("Status"));
  });
  return app.notFound(c => {
    c.status(404);
    return html(c, <Layout active=""><section class="section">
      <p class="eyebrow">404</p><h1>Page not found</h1>
      <Button asChild><a href="/feeds">Browse feeds</a></Button>
    </section></Layout>, options("Page not found"));
  });
}
