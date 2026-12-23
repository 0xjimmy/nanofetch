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
import Feeds, { loadFeeds } from "./feeds";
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

function Layout({ active, children, remote = false }: { active: string; children: ComponentChildren; remote?: boolean | undefined }) {
  const label = remote ? "Remote" : "Mock local";
  return <div class="flex min-h-screen flex-col">
    <header class="border-b">
      <div class="shell flex flex-wrap items-center gap-x-5 gap-y-3 py-4">
        <a href="/" class="font-mono text-xl font-bold tracking-tight">nanofetch<span class="text-amber-600">_</span></a>
        <div class="order-last w-full md:order-none md:w-auto"><Navigation active={active} /></div>
        <div class="ml-auto flex items-center gap-2">
          <Badge variant="secondary" class="hidden lg:inline-flex">V1 preview · {label}</Badge>
          {active !== "Docs" && <Theme props={{}} />}
          <Button size="sm" asChild><a href="/feeds">Try a feed</a></Button>
        </div>
      </div>
    </header>
    <main class="shell flex-1">{children}</main>
    <footer class="border-t"><div class="shell flex flex-wrap justify-between gap-5 py-7">
      <span class="muted">nanofetch.dev · V1 preview · {label} gateway</span><Navigation active={active} />
    </div></footer>
  </div>;
}

export type WebBindings =
  | { gateway: (request: Request) => Promise<Response>; remote: boolean; unavailable?: false }
  | { unavailable: true; mode: string; remote?: false };
type Env = { Bindings: WebBindings };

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
  // Only the build and standalone Fetch tests omit the gateway binding.
  let fixtures: Promise<GatewayStore> | undefined;
  function client(c: Context<Env>) {
    const env = c.env;
    if (env?.unavailable) throw new Error("Gateway unavailable");
    return createNanoFetchClient({
      baseUrl: c.req.url,
      requestFetch: (url, init) => {
        const request = new Request(url, init);
        if (env?.gateway) return env.gateway(request);
        return handleGatewayRequest(request, { store: fixtures ??= createMemoryGatewayStore() });
      },
    });
  }

  app.onError((error, c) => {
    if (!c.env?.remote && !c.env?.unavailable) throw error;
    c.status(503);
    if (c.req.path === "/status") {
      const mode = c.env.unavailable ? c.env.mode : "remote";
      return html(c, <Layout active="Status" remote={c.env.remote}>
        <Health props={{ health: unavailableHealth(mode), count: 0 }} />
      </Layout>, options("Status"));
    }
    return html(c, <Layout active="" remote={c.env.remote}><section class="section">
      <p class="eyebrow">503 // Unavailable</p><h1>Gateway unavailable</h1>
      <p class="muted">The gateway did not return a valid V1 response.</p>
      <Button asChild><a href="/status">Inspect service status</a></Button>
    </section></Layout>, options("Gateway unavailable"));
  });

  app.get("/", page<"/", Env>({ ...options("Home"), prerender: true }, async c =>
    <Layout active="Home" remote={c.env?.remote}><Home feeds={await client(c).getFeeds()} /></Layout>));
  app.get("/docs", page<"/docs", Env>({ title: "Quickstart · NanoFetch", styles: [assets.style], prerender: true }, c =>
    <Layout active="Docs" remote={c.env?.remote}><Docs /></Layout>));
  app.get("/feeds", async c => {
    const initial = await loadFeeds(client(c));
    return html(c, <Layout active="Feeds" remote={c.env?.remote}>
      <Catalog props={{ initial, query: c.req.query("q") ?? "" }} />
    </Layout>, options("Feed collections"));
  });
  app.get("/feeds/:policyHash", async c => {
    const api = client(c);
    const hash = c.req.param("policyHash");
    const feed = (await api.getFeeds()).find(item => item.policyHash === hash);
    if (!feed) return c.notFound();
    const [policy, history] = await Promise.all([
      api.getPolicy(feed.policyHash), api.getFeedHistory(feed.policyHash, { from: 1, to: Date.now() + 1, limit: 24 }),
    ]);
    return html(c, <Layout active="Feeds" remote={c.env?.remote}>
      <FeedDetail feed={feed} policy={policy} rows={history.items} />
    </Layout>, options("Feed details"));
  });
  app.get("/playground", async c => {
    const feeds = await client(c).getFeeds();
    const selected = c.req.query("policyHash");
    const chosen = feeds.find(feed => feed.policyHash === selected) ?? feeds[0];
    if (!chosen) return c.notFound();
    return html(c, <Layout active="Playground" remote={c.env?.remote}><Builder props={{
      feeds, initialHash: chosen.policyHash, customUrl: c.req.query("url") ?? "",
      verifierUrl: assets.verifier, cutoff: Date.now() - 30_000,
    }} /></Layout>, options("Playground"));
  });
  app.get("/status", async c => {
    const api = client(c);
    const [health, feeds] = await Promise.all([api.getHealth(), api.getFeeds()]);
    return html(c, <Layout active="Status" remote={c.env?.remote}>
      <Health props={{ health, count: feeds.length }} />
    </Layout>, options("Status"));
  });
  return app.notFound(c => {
    c.status(404);
    return html(c, <Layout active="" remote={c.env?.remote}><section class="section">
      <p class="eyebrow">404</p><h1>Page not found</h1>
      <Button asChild><a href="/feeds">Browse feeds</a></Button>
    </section></Layout>, options("Page not found"));
  });
}
