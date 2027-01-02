import { Hono, type Context } from "hono";
import { createNanoFetchClient, NanoFetchError } from "@nanofetch/sdk";
import type { entries } from "../tooling/build";
import type { AssetMap } from "../tooling/preact/build";
import { html, island, IslandClicks, page } from "../tooling/preact/server";
import { ThemeScript } from "@/components/theme";
import { Button } from "@/components/ui/button";
import { Layout, ThemeSwitch } from "@/layout";
import { catalogFeeds } from "./catalog";
import { feedTitle } from "./feed-meta";
import { DocsNavigation } from "./navigation";
import { chapters, Docs } from "./routes/docs/page";
import FeedDetail from "./routes/feeds/detail";
import { loadFeedDetail, loadFeeds } from "./routes/feeds/data";
import Feeds from "./routes/feeds/page";
import { Home } from "./routes/home/page";
import { customTemplate, feedTemplate } from "./routes/playground/draft";
import Playground from "./routes/playground/page";
import Status, { loadHealth } from "./routes/status/page";

const Theme = island("theme", ThemeSwitch);
const Catalog = island("feeds", Feeds);
const Detail = island("history", FeedDetail);
const Builder = island("playground", Playground);
const Health = island("status", Status);

// Both native speculation and the hover fallback use this list of public links.
const publicLinks = [
  '[href="/"]', ...chapters.map(({ path }) => `[href="${path}"]`), '[href="/status"]',
  '[href="/feeds"]', '[href^="/feeds/0x"]:not([href*="?"])',
  '[href="/playground"]', '[href^="/playground#"]', '[href="/playground?custom=1"]',
  '[href^="/playground?policyHash=0x"]:not([href*="&"])',
];
const where = {
  selector_matches: `a:is(${publicLinks.join(",")}):not([data-private],[download],[ping],[referrerpolicy],[rel~=external],[rel~=noreferrer],[aria-disabled=true],[target]:not([target="_self"]))`,
};
const speculation = JSON.stringify({
  prefetch: [{ where, eagerness: "moderate" }],
  prerender: [{ where, eagerness: "conservative" }],
});

// Allow a prefetched document to survive the click. Never cache search text or custom URLs.
function publicPageCache(c: Context<Env>) {
  const { search } = new URL(c.req.url);
  if (search && !/^\?(?:custom=1|policyHash=0x[\da-f]{64}|range=(?:1H|24H|7D|30D)(?:&chart=candlestick)?)$/.test(search)) return false;
  return { browser: 5, revalidate: 15, stale: 60, staleIfError: 300 };
}

export type WebBindings =
  | { gateway: (request: Request) => Promise<Response>; remote: boolean; unavailable?: false }
  | { unavailable: true; remote?: false };
type Env = { Bindings: WebBindings };

function layout() {
  return { themeSwitch: <Theme props={{}} /> };
}

function Icons() {
  return <>
    <link rel="icon" type="image/svg+xml" href="/nf04-icon-light.svg" />
    <link rel="icon" type="image/svg+xml" media="(prefers-color-scheme: dark)" href="/nf04-icon-dark.svg" />
  </>;
}

export default function createApp(assets: AssetMap<typeof entries>) {
  const app = new Hono<Env>();
  const options = (title: string, cache: ReturnType<typeof publicPageCache> = false) => ({
    title: title + " · NanoFetch", styles: [assets.style],
    cache,
    head: <>
      <Icons /><ThemeScript /><IslandClicks />
      <script type="speculationrules" data-hover dangerouslySetInnerHTML={{ __html: speculation }} />
      <link rel="preload" href="/fonts/inter-tight-latin.woff2" as="font" type="font/woff2" crossOrigin="anonymous" />
      <link rel="preload" href="/fonts/jetbrains-mono-latin.woff2" as="font" type="font/woff2" crossOrigin="anonymous" />
      <script type="module" src={assets.rail} {...{ blocking: "render" }} />
    </>,
    script: assets.client,
  } as const);
  function gateway(c: Context<Env>, url: string | URL, init?: RequestInit) {
    if (!c.env || c.env.unavailable) throw new Error("Gateway unavailable");
    return c.env.gateway(new Request(new URL(url, c.req.url), { ...init, redirect: "manual" }));
  }

  function client(c: Context<Env>) {
    return createNanoFetchClient({ baseUrl: c.req.url, requestFetch: (url, init) => gateway(c, url, init) });
  }

  app.onError((error, c) => {
    const outage = error instanceof NanoFetchError && (error.status === 0 || error.status >= 500);
    if (!c.env?.remote && !c.env?.unavailable && !outage) throw error;
    c.status(503);
    if (c.req.path === "/status") {
      return html(c, <Layout active="Status" {...layout()}>
        <Health props={{ health: null, feeds: null }} />
      </Layout>, options("Status"));
    }
    return html(c, <Layout active="" {...layout()}><section class="section">
      <p class="eyebrow">503 · Unavailable</p><h1>Gateway unavailable</h1>
      <p class="muted">The gateway did not return a valid API response.</p>
      <Button asChild><a href="/status">Inspect service status</a></Button>
    </section></Layout>, options("Gateway unavailable"));
  });

  app.get("/", page<"/", Env>({ ...options("Home"), prerender: true }, async c =>
    <Layout active="Home" sections={["hero", "catalog", "custom-feeds", "verification", "self-hosting"]} {...layout()}>
      <Home feeds={await catalogFeeds()} />
    </Layout>));
  for (const [index, chapter] of chapters.entries()) {
    const doc = options(chapter.title);
    const head = <>{doc.head}<DocsNavigation /></>;
    app.get(chapter.path, page<string, Env>({ ...doc, head, prerender: true }, c =>
      <Layout active="Docs" sections={chapter.sections.map(section => section.id)} sectionPrefix={`${index + 1}.`} {...layout()}>
        <Docs chapter={chapter} />
      </Layout>));
  }
  app.get("/feeds", async c => {
    const initial = await loadFeeds(client(c));
    return html(c, <Layout active="Feeds" sections={["collections", "results"]} {...layout()}>
      <Catalog props={{
        initial, query: c.req.query("q") ?? "",
        initialGrid: c.req.query("view") === "grid", initialCategory: c.req.query("category") ?? "All",
      }} />
    </Layout>, options("Curated Feeds", publicPageCache(c)));
  });
  app.get("/feeds/:policyHash", async c => {
    const api = client(c);
    const hash = c.req.param("policyHash");
    const feed = (await api.getFeeds()).find(item => item.policyHash === hash);
    if (!feed) return c.notFound();
    const detail = await loadFeedDetail(api, feed, c.req.query("range"));
    return html(c, <Layout active="Feeds" sections={["feed", "receipt", "observations"]}
      builderHref={"/playground?policyHash=" + feed.policyHash + "#builder"} {...layout()}>
      <Detail props={{ ...detail, initialCandles: c.req.query("chart") === "candlestick" }} />
    </Layout>, options(feedTitle(feed.label), publicPageCache(c)));
  });
  app.get("/playground", async c => {
    const api = client(c);
    const feeds = await api.getFeeds();
    const selected = c.req.query("policyHash");
    const chosen = feeds.find(feed => feed.policyHash === selected);
    if (selected && !chosen) return c.notFound();
    const url = c.req.query("url");
    const initial = url || c.req.query("custom") === "1" ? customTemplate(url ?? "")
      : chosen ? await feedTemplate(api, chosen) : null;
    return html(c, <Layout active="Playground" {...layout()}><Builder props={{
      feeds, initial, verifierUrl: assets.verifier,
    }} /></Layout>, options("Builder", publicPageCache(c)));
  });
  app.get("/status", async c => {
    const snapshot = await loadHealth(client(c));
    return html(c, <Layout active="Status" {...layout()}>
      <Health props={snapshot} />
    </Layout>, options("Status", publicPageCache(c)));
  });
  return app.notFound(c => {
    c.status(404);
    return html(c, <Layout active="" {...layout()}><section class="section">
      <p class="eyebrow">404</p><h1>Page not found</h1>
      <Button asChild><a href="/feeds">Browse feeds</a></Button>
    </section></Layout>, options("Page not found"));
  });
}
