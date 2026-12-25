import { island } from "../../../tooling/preact/server";
import { featuredFeeds, volumeURL } from "@/lib/feeds";
import { FeedSearch } from "@/components/feed-picker";
import { FeedGlyph } from "@/components/feed-glyph";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { TableCell, TableRow } from "@/components/ui/table";
import { DataTable, formatValue } from "@/layout";
import { UseFeed } from "../feeds/shared";
import type { loadSummaries } from "../feeds/data";

const Search = island("search", FeedSearch);
type Items = Awaited<ReturnType<typeof loadSummaries>>;

function Horizon({ position }: { position: "catalog" | "proof" | "footer" }) {
  const height = { catalog: "h-16", proof: "h-10", footer: "h-8" }[position];
  return <div class={"ruled frame-inset isolate flex items-center justify-between bg-muted " + height}>
    <span aria-hidden="true" class="horizon-texture" data-position={position} />
    {position === "catalog" && <>
      <Badge variant="outline" class="bg-background text-muted-foreground">Feed Collections</Badge>
      <Badge variant="outline" class="bg-background text-muted-foreground">Sample data</Badge>
    </>}
  </div>;
}

function Hero({ items }: { items: Items }) {
  return <section id="hero" class="ruled pt-14 md:pt-28">
    <div class="frame-inset mx-auto max-w-[780px] space-y-6 text-center">
      <Badge variant="secondary" class="gap-2 px-3 py-1 tracking-[.04em] uppercase">
        <span aria-hidden="true" class="size-1.5 rounded-full bg-signal" />01 // Verifiable public API feeds
      </Badge>
      <h1 class="page-title">What data does your app need?</h1>
      <p class="mx-auto max-w-[560px] text-pretty text-muted-foreground">
        Choose a feed or paste a public API URL. Get the fields you need with a proof your app or smart contract can verify.
      </p>
      <div class="pt-2"><Search props={{ feeds: items.map(item => item.feed) }} /></div>
    </div>
    <img src="/mountains.svg" width="1200" height="220" alt="" draggable={false}
      class="alpine-panorama pointer-events-none mt-8 select-none md:mt-16" />
  </section>;
}

function Catalog({ items }: { items: Items }) {
  const latest = new Map(items.map(item => [item.feed.policyHash, item.latest]));
  return <section id="catalog" class="ruled landing-band space-y-6">
    <div class="flex flex-wrap items-end justify-between gap-6">
      <div class="space-y-1">
        <p class="eyebrow">02 // Catalog</p>
        <h2 class="section-title">Explore curated feeds</h2>
      </div>
      <Button asChild variant="outline" class="bg-muted font-mono text-xs">
        <a href="/feeds">Browse Feed Collections →</a>
      </Button>
    </div>
    <div class="catalog-table">
      <DataTable headings={["Feed", "Category", "Source", "Sample value", ""]}>
        {featuredFeeds(items.map(item => item.feed)).map(feed => {
          const row = latest.get(feed.policyHash);
          return <TableRow key={feed.policyHash} class="feed-row">
            <TableCell><a class="inline-flex items-center gap-2 font-semibold hover:underline" href={"/feeds/" + feed.policyHash}>
              <FeedGlyph feed={feed} />{feed.label}
            </a></TableCell>
            <TableCell>{feed.category === "Other" ? "Other public data" : feed.category}</TableCell>
            <TableCell>{feed.source}</TableCell>
            <TableCell>{row ? formatValue(feed, row) : "Unavailable"}</TableCell>
            <TableCell><UseFeed feed={feed} /></TableCell>
          </TableRow>;
        })}
      </DataTable>
    </div>
  </section>;
}

function CustomFeed() {
  return <section id="custom-feeds" class="ruled grid bg-muted lg:grid-cols-12">
    <div class="landing-band space-y-4 border-b lg:col-span-5 lg:border-r lg:border-b-0">
      <p class="eyebrow" data-rail-start>03 // Custom feeds</p>
      <h2 class="section-title">Use your own API</h2>
      <p class="text-pretty text-muted-foreground">
        Need 24-hour trading volume for ETH/USD on Coinbase? Select the volume field to get the amount in ETH.
      </p>
      <Button asChild class="font-mono text-xs">
        <a href={"/playground?url=" + encodeURIComponent(volumeURL)}>Open builder →</a>
      </Button>
    </div>
    <div class="landing-band grid min-w-0 gap-6 sm:grid-cols-2 lg:col-span-7">
      <Card class="min-w-0">
        <CardContent class="flex h-full flex-col gap-4">
          <div class="dither-rule" aria-hidden="true" />
          <h3 class="eyebrow">Source JSON (sample)</h3>
          <code class="text-xs leading-6">{'{ '}<mark class="bg-signal/20 px-1 py-0.5 font-semibold text-foreground">{'"volume": "1234.50"'}</mark>{' }'}</code>
          <code class="mt-auto text-xs break-all text-muted-foreground">/products/ETH-USD/stats</code>
        </CardContent>
      </Card>
      <Card class="min-w-0 border-foreground">
        <CardContent class="flex h-full flex-col justify-between gap-4">
          <div class="actions justify-between">
            <h3 class="eyebrow">Typed result</h3>
            <Badge variant="secondary">Sample</Badge>
          </div>
          <p class="font-mono text-title font-semibold tabular-nums">1,234.50 ETH</p>
          <code class="text-xs text-muted-foreground">$.volume</code>
        </CardContent>
      </Card>
    </div>
  </section>;
}

const checks = [
  ["01 // Source origin", "Origin check", "The enclave checks the HTTPS connection and reads the fields you selected."],
  ["02 // Trust boundary", "What you trust", "You rely on the source for accuracy, AWS Nitro to run the agreed code, and your verifier to check the proof."],
  ["03 // Freshness", "Check age", "Your app checks when NanoFetch read the source. For example, it can reject a price observed more than 60 seconds ago."],
] as const;

function Verification() {
  return <section id="verification" class="ruled">
    <div class="landing-band flex flex-wrap items-end justify-between gap-6 border-b">
      <div class="max-w-2xl space-y-3">
        <p class="eyebrow" data-rail-start>04 // Verification</p>
        <h2 class="section-title">What the proof covers</h2>
        <p class="text-pretty text-muted-foreground">NanoFetch checks the HTTPS source and extracts the fields you chose. Your app can verify which feed the result came from and when NanoFetch observed it.</p>
      </div>
      <a class="link font-mono text-xs" href="/docs">Quickstart →</a>
    </div>
    <figure class="frame-inset space-y-4 border-b py-10 font-mono text-xs text-muted-foreground">
      <figcaption class="actions justify-between uppercase">
        <span>[ Verification pipeline ]</span><span>HTTPS → Nitro Enclave → Verifier</span>
      </figcaption>
      <pre class="overflow-x-auto leading-relaxed" aria-label="A public API sends data over HTTPS to an AWS Nitro Enclave. Your app receives the proof and payload.">{`+---------------+     HTTPS      +-------------------+     PROOF + PAYLOAD     +---------------+
|  PUBLIC API   | -------------> | AWS NITRO ENCLAVE | ----------------------> |   YOUR APP    |
+---------------+                +-------------------+                         +---------------+`}</pre>
    </figure>
    <div class="grid divide-y md:grid-cols-3 md:divide-x md:divide-y-0">
      {checks.map(([label, title, text]) => <div key={title} class="space-y-3 p-5 sm:p-8 lg:p-12">
        <div class="dither-rule" aria-hidden="true" />
        <p class="eyebrow">{label}</p>
        <h3>{title}</h3>
        <p class="text-pretty text-muted-foreground">{text}</p>
      </div>)}
    </div>
    <p class="frame-inset border-t py-4 font-mono text-xs text-muted-foreground">This preview uses sample data. The mock verifier cannot check a Nitro registration proof.</p>
  </section>;
}

function SelfHosting() {
  return <section id="self-hosting" class="frame-inset flex flex-wrap items-center justify-between gap-6 py-12">
    <div class="max-w-xl space-y-2">
      <p class="eyebrow">05 // Self-hosting</p>
      <h2>Run your own gateway</h2>
      <p class="text-muted-foreground">Run the open-source gateway and Nitro Enclave in your own AWS and Cloudflare accounts. Set your own rate limits and cache rules.</p>
    </div>
    <div class="actions font-mono">
      <Button asChild class="text-xs"><a href="/docs/self-hosting">Deployment docs</a></Button>
      <Button asChild variant="outline" class="text-xs"><a href="https://github.com/0xjimmy/nanofetch">GitHub ↗</a></Button>
    </div>
  </section>;
}

export function Home({ items }: { items: Items }) {
  return <>
    <Hero items={items} />
    <Horizon position="catalog" />
    <Catalog items={items} />
    <CustomFeed />
    <Horizon position="proof" />
    <Verification />
    <Horizon position="footer" />
    <SelfHosting />
  </>;
}
