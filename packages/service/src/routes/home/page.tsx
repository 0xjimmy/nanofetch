import { island } from "../../../tooling/preact/server";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CodeBlock } from "@/components/ui/code-block";
import { TableCell, TableRow } from "@/components/ui/table";
import { exampleObservation } from "../../cloudflare/store";
import type { TrackedFeed } from "@nanofetch/sdk";
import { DataTable, Panel, schemaText } from "@/layout";
import { FeedSearch } from "@/layout";

const Search = island("search", FeedSearch);
const checks: [string, string][] = [
  ["Origin check", "The enclave checks the HTTPS certificate and extracts the fields in your policy."],
  ["What you trust", "The receipt binds the result to a policy and a session. The source can still report an incorrect value."],
  ["Check age", "Compare the signed observation time with your cutoff. Check the source time separately."],
];

export function Home({ feeds }: { feeds: TrackedFeed[] }) {
  return <>
    <section class="section">
      <div class="split lg:items-center lg:gap-14">
        <div class="space-y-6">
          <p class="eyebrow">01 // Hero</p>
          <h1 class="text-5xl tracking-[-0.05em] sm:text-6xl">What data does your app need?</h1>
          <p class="max-w-md text-lg text-muted-foreground">Choose a feed or enter a public API URL. Get a field your app can verify.</p>
          <Search props={{}} />
        </div>
        <Panel title="BTC/USD · Sample data">
          <CodeBlock label="response.json" copyable={false} code={JSON.stringify(exampleObservation.response, null, 2)} />
          <div class="flex flex-wrap items-center justify-between gap-3">
            <strong class="bg-amber-400/20 px-2 font-mono text-2xl">$4.00000100</strong>
            <Badge variant="secondary">Mock receipt · Unverified</Badge>
          </div>
          <p class="font-mono text-xs">Signed observedAtMs · {exampleObservation.result.observedAtMs}</p>
          <a class="link text-sm" href={"/playground?policyHash=" + exampleObservation.request.policyHash}>Inspect the example</a>
        </Panel>
      </div>
      <img src="/mountains.svg" width="1200" height="220" alt="" class="w-full dark:hue-rotate-180 dark:invert" />
    </section>
    <section class="section">
      <p class="eyebrow">02 // Catalog</p>
      <div class="actions justify-between"><h2>Explore curated feeds</h2><a class="link" href="/feeds">All feeds →</a></div>
      <DataTable headings={["Feed", "Category", "Source", "Output schema", "Interval"]}>
        {feeds.slice(0, 5).map(feed => <TableRow key={feed.policyHash}>
          <TableCell><a class="link" href={"/feeds/" + feed.policyHash}>{feed.label}</a></TableCell>
          <TableCell><Badge variant="secondary">{feed.category}</Badge></TableCell>
          <TableCell>{feed.source}</TableCell><TableCell><code>{schemaText(feed.schema)}</code></TableCell>
          <TableCell>{feed.intervalSeconds} s</TableCell>
        </TableRow>)}
      </DataTable>
    </section>
    <section class="section">
      <p class="eyebrow">03 // Custom Feeds</p>
      <div class="split">
        <div class="space-y-4"><h2>Use your own API</h2>
          <p class="muted">Choose the source, extraction rule and output type. The local mock supports the example price policy.</p>
          <Button asChild><a href="/playground?url=https%3A%2F%2Foracle.example%2Fprice%3Fasset%3DBTC">Edit a policy</a></Button>
        </div>
        <Panel title="Extraction preview">
          <CodeBlock copyable={false} code={"GET /price?asset=BTC\ntrade.price → uint128(decimal(trade.price) * 10**8)\ntrade.time  → uint64(trade.time)"} />
        </Panel>
      </div>
    </section>
    <section class="section">
      <p class="eyebrow">04 // Verification</p><h2>What the proof covers</h2>
      <div class="grid gap-4 md:grid-cols-3">{checks.map(([title, text]) =>
        <Panel key={title} title={title}><p class="muted">{text}</p></Panel>)}</div>
      <p class="muted">This preview uses synthetic data. The mock checks give no cryptographic guarantee.</p>
    </section>
    <section class="section">
      <p class="eyebrow">05 // Self-Hosting</p>
      <div class="split lg:items-center">
        <Panel title="Run your own gateway">
          <p class="muted">Use the NanoFetch CLI to check your AWS and Cloudflare setup for SST v4.</p>
          <CodeBlock mode="terminal" copyable={false} code="pnpm nf doctor --tier hosted --json" />
          <a class="link" href="/docs#self-hosting">Read the setup notes</a>
        </Panel>
        <img src="/observatory.svg" alt="" width="460" height="440" class="mx-auto w-52 dark:hue-rotate-180 dark:invert" />
      </div>
    </section>
  </>;
}
