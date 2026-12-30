import Catalog from "./catalog";
import { island } from "../../../tooling/preact/server";
import { featuredFeeds, volumeURL } from "../../feed-meta";
import { FeedSearch } from "@/components/feed-picker";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { type TrackedFeed } from "@nanofetch/sdk";

const Search = island("search", FeedSearch);
type Props = { feeds: TrackedFeed[] };
const Featured = island("featured", Catalog);

function Horizon({ position }: { position: "catalog" | "proof" | "footer" }) {
  const height = { catalog: "h-16", proof: "h-10", footer: "h-8" }[position];
  return <div class={"ruled frame-inset isolate bg-muted " + height}>
    <span aria-hidden="true" class="horizon-texture" data-position={position} />
  </div>;
}

function Hero({ feeds }: Props) {
  return <section id="hero" class="ruled pt-14 md:pt-28">
    <div class="frame-inset mx-auto max-w-[780px] space-y-6 text-center">
      <Badge variant="secondary" class="gap-2 px-3 py-1 tracking-[.04em] uppercase">
        <span aria-hidden="true" class="size-1.5 rounded-full bg-signal" />Verifiable public API feeds
      </Badge>
      <h1 class="page-title">What data does your app need?</h1>
      <p class="mx-auto max-w-[560px] text-pretty text-muted-foreground">
        Choose a feed or enter a public API URL to define the fields your app needs.
      </p>
      <div class="pt-2"><Search props={{ feeds: feeds }} /></div>
    </div>
    <img src="/mountains.svg" width="1200" height="220" alt="" draggable={false}
      class="alpine-panorama pointer-events-none mt-8 select-none md:mt-16" />
  </section>;
}

function CustomFeed() {
  return <section id="custom-feeds" class="ruled grid bg-muted lg:grid-cols-12">
    <div class="landing-band space-y-4 border-b lg:col-span-5 lg:border-r lg:border-b-0">
      <h2 class="section-title" data-rail-start>Use your own API</h2>
      <p class="text-pretty text-muted-foreground">
        Select a field from a public HTTPS response. This example uses 24-hour ETH/USD volume from Coinbase.
      </p>
      <Button asChild>
        <a href={"/playground?url=" + encodeURIComponent(volumeURL)}>Open builder →</a>
      </Button>
    </div>
    <div class="landing-band grid min-w-0 gap-6 sm:grid-cols-2 lg:col-span-7">
      <Card class="min-w-0">
        <CardContent class="flex h-full flex-col gap-4">
          <div class="dither-rule" aria-hidden="true" />
          <h3 class="eyebrow">Source JSON</h3>
          <code class="text-xs leading-6">{'{ '}<mark class="bg-signal/20 px-1 py-0.5 font-semibold text-foreground">{'"volume": "1234.50"'}</mark>{' }'}</code>
          <code class="mt-auto text-xs break-all text-muted-foreground">/products/ETH-USD/stats</code>
        </CardContent>
      </Card>
      <Card class="min-w-0 border-foreground">
        <CardContent class="flex h-full flex-col justify-between gap-4">
          <h3 class="eyebrow">Extracted field</h3>
          <p class="font-mono text-title font-semibold tabular-nums">1,234.50 ETH</p>
          <code class="text-xs text-muted-foreground">$.volume</code>
        </CardContent>
      </Card>
    </div>
  </section>;
}

const checks = [
  ["Origin", "The enclave verifies the HTTPS connection and extracts only the fields defined in your policy."],
  ["Trust boundary", "You rely on the API source for accuracy, AWS Nitro for execution, and your verifier for the proof."],
  ["Freshness", "Check the signed observation timestamp in your app and reject stale readings."],
] as const;

function Verification() {
  return <section id="verification" class="ruled">
    <div class="landing-band flex flex-wrap items-end justify-between gap-6 border-b">
      <div class="max-w-2xl space-y-3">
        <h2 class="section-title" data-rail-start>What the proof covers</h2>
        <p class="text-pretty text-muted-foreground">
          An AWS Nitro Enclave fetches the HTTPS source, extracts your fields, and signs a receipt your app verifies.
        </p>
      </div>
      <a class="link font-mono text-xs" href="/docs">Quickstart →</a>
    </div>
    <figure class="frame-inset space-y-4 border-b py-10 font-mono text-xs text-muted-foreground">
      <figcaption class="actions justify-between uppercase">
        <span>Verification pipeline</span><span>HTTPS → Nitro Enclave → Verifier</span>
      </figcaption>
      <pre class="overflow-x-auto leading-relaxed" aria-label="A public API sends data over HTTPS to an AWS Nitro Enclave. Your app receives the proof and payload.">{`+---------------+     HTTPS      +-------------------+     PROOF + PAYLOAD     +---------------+
|  PUBLIC API   | -------------> | AWS NITRO ENCLAVE | ----------------------> |   YOUR APP    |
+---------------+                +-------------------+                         +---------------+`}</pre>
    </figure>
    <div class="grid divide-y md:grid-cols-3 md:divide-x md:divide-y-0">
      {checks.map(([title, text]) => <div key={title} class="space-y-3 p-5 sm:p-8 lg:p-12">
        <div class="dither-rule" aria-hidden="true" />
        <h3>{title}</h3>
        <p class="text-pretty text-muted-foreground">{text}</p>
      </div>)}
    </div>
  </section>;
}

function SelfHosting() {
  return <section id="self-hosting" class="frame-inset flex flex-wrap items-center justify-between gap-6 py-12">
    <div class="max-w-xl space-y-2">
      <h2>Run your own gateway</h2>
      <p class="text-muted-foreground">Deploy the open-source gateway and Nitro Enclave in your own AWS and Cloudflare accounts.</p>
    </div>
    <div class="actions">
      <Button asChild><a href="/docs/self-hosting">Deployment docs</a></Button>
      <Button asChild variant="outline"><a href="https://github.com/0xjimmy/nanofetch">GitHub ↗</a></Button>
    </div>
  </section>;
}

export function Home({ feeds }: Props) {
  return <>
    <Hero feeds={feeds} />
    <Horizon position="catalog" />
    <Featured props={{ feeds: featuredFeeds(feeds) }} />
    <CustomFeed />
    <Horizon position="proof" />
    <Verification />
    <Horizon position="footer" />
    <SelfHosting />
  </>;
}
