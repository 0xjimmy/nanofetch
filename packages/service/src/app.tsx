import { Hono, type Context } from "hono";
import { createNanoFetchClient } from "@nanofetch/sdk";
import type { entries } from "../tooling/build";
import type { AssetMap } from "../tooling/preact/build";
import { html, island, IslandClicks, page } from "../tooling/preact/server";
import { ThemeScript } from "@/components/theme";
import { Button } from "@/components/ui/button";
import { Layout, ThemeSwitch } from "@/layout";
import { createMemoryGatewayStore, type GatewayStore } from "./cloudflare/store";
import { handleApiRequest } from "./routes/api";
import { Docs } from "./routes/docs/page";
import { FeedDetail } from "./routes/feeds/detail";
import Feeds, { loadFeeds } from "./routes/feeds/page";
import { Home } from "./routes/home/page";
import Playground from "./routes/playground/page";
import Status from "./routes/status/page";

const Theme = island("theme", ThemeSwitch);
const Catalog = island("feeds", Feeds);
const Builder = island("playground", Playground);
const Health = island("status", Status);

export type WebBindings =
  | { gateway: (request: Request) => Promise<Response>; remote: boolean; unavailable?: false }
  | { unavailable: true; mode: string; remote?: false };
type Env = { Bindings: WebBindings };

function layout(c: Context<Env>) {
  return {
    label: c.env?.unavailable ? "Unavailable" : c.env?.remote ? "Remote" : "Mock local",
    themeSwitch: c.req.path === "/docs" ? null : <Theme props={{}} />,
  };
}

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
        // The local Worker runtime supports manual redirects for internal requests.
        const request = new Request(url, { ...init, redirect: "manual" });
        if (env?.gateway) return env.gateway(request);
        return handleApiRequest(request, fixtures ??= createMemoryGatewayStore());
      },
    });
  }

  app.onError((error, c) => {
    if (!c.env?.remote && !c.env?.unavailable) throw error;
    c.status(503);
    if (c.req.path === "/status") {
      const mode = c.env.unavailable ? c.env.mode : "remote";
      return html(c, <Layout active="Status" {...layout(c)}>
        <Health props={{ health: unavailableHealth(mode), count: 0 }} />
      </Layout>, options("Status"));
    }
    return html(c, <Layout active="" {...layout(c)}><section class="section">
      <p class="eyebrow">503 // Unavailable</p><h1>Gateway unavailable</h1>
      <p class="muted">The gateway did not return a valid API response.</p>
      <Button asChild><a href="/status">Inspect service status</a></Button>
    </section></Layout>, options("Gateway unavailable"));
  });

  app.get("/", page<"/", Env>({ ...options("Home"), prerender: true }, async c =>
    <Layout active="Home" {...layout(c)}><Home feeds={await client(c).getFeeds()} /></Layout>));
  app.get("/docs", page<"/docs", Env>({ title: "Quickstart · NanoFetch", styles: [assets.style], prerender: true }, c =>
    <Layout active="Docs" {...layout(c)}><Docs /></Layout>));
  app.get("/feeds", async c => {
    const initial = await loadFeeds(client(c));
    return html(c, <Layout active="Feeds" {...layout(c)}>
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
    return html(c, <Layout active="Feeds" {...layout(c)}>
      <FeedDetail feed={feed} policy={policy} rows={history.items} />
    </Layout>, options("Feed details"));
  });
  app.get("/playground", async c => {
    const feeds = await client(c).getFeeds();
    const selected = c.req.query("policyHash");
    const chosen = feeds.find(feed => feed.policyHash === selected) ?? feeds[0];
    if (!chosen) return c.notFound();
    return html(c, <Layout active="Playground" {...layout(c)}><Builder props={{
      feeds, initialHash: chosen.policyHash, customUrl: c.req.query("url") ?? "",
      verifierUrl: assets.verifier, cutoff: Date.now() - 30_000,
    }} /></Layout>, options("Playground"));
  });
  app.get("/status", async c => {
    const api = client(c);
    const [health, feeds] = await Promise.all([api.getHealth(), api.getFeeds()]);
    return html(c, <Layout active="Status" {...layout(c)}>
      <Health props={{ health, count: feeds.length }} />
    </Layout>, options("Status"));
  });
  return app.notFound(c => {
    c.status(404);
    return html(c, <Layout active="" {...layout(c)}><section class="section">
      <p class="eyebrow">404</p><h1>Page not found</h1>
      <Button asChild><a href="/feeds">Browse feeds</a></Button>
    </section></Layout>, options("Page not found"));
  });
}
