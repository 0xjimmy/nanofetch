import { island } from "../../lib/preact/server";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CodeBlock } from "@/components/ui/code-block";
import { Separator } from "@/components/ui/separator";
import { TableCell, TableRow } from "@/components/ui/table";
import { exampleObservation } from "@/gateway/fixtures";
import type { TrackedFeed } from "@/sdk";
import { DataTable, Panel, schemaText } from "./common";
import { FeedSearch } from "./controls";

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

const quickstart = `const response = await fetch("/v1/observe", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-API-Key": "mock-local" },
  body: JSON.stringify({
    policyHash: "${exampleObservation.request.policyHash}",
    observedAfterMs: Date.now() - 30000
  })
})
const result = await response.json()`;

export function Docs() {
  return <article class="mx-auto max-w-3xl space-y-7 py-12">
    <p class="eyebrow">Docs // V1 preview</p>
    <h1>Quickstart</h1>
    <p>Run this request from the local preview. The mock gateway simulates a BTC/USD observation.</p>
    <Panel title="POST /v1/observe">
      <CodeBlock label="request.js" copyable={false} wrap code={quickstart} />
      <a class="link" href="/playground">Open the playground</a>
    </Panel>
    <Separator />
    <h2>Access &amp; Payments</h2>
    <p class="muted">Choose one method per request. The mock charges no money. Public feeds contain no receipts.</p>
    <DataTable headings={["Method", "Request header", "Billing unit"]}>
      {[["API key", "X-API-Key"], ["x402", "Payment-Signature"], ["MPP", "Authorization: Payment …"]].map(([method, header]) =>
        <TableRow key={method}><TableCell>{method}</TableCell><TableCell><code>{header}</code></TableCell>
          <TableCell>One result or history page</TableCell></TableRow>)}
    </DataTable>
    <Accordion type="multiple" defaultValue={["policy", "history", "verification", "self-hosting"]}>
      {([
        ["policy", "PolicyV1 & Source Guards", "Set the HTTPS request, extraction program, output types and time limit. The sample returns a uint128 price scaled by 10⁸ and a uint64 trade time. Its guards reject trades over 30 seconds old at collection."],
        ["history", "History Pagination", "Call GET /v1/history with policyHash, from, to and limit. Use Unix milliseconds. The range excludes to. Pass nextCursor as cursor with the same parameters until nextCursor is null."],
        ["verification", "Verification", "Fetch GET /v1/sessions/{keyHash}. Use verifyLive with the original observedAfterMs cutoff. Use verifyHistory for each archived receipt. Reject a missing registration proof. Never retry a failed live check as history."],
        ["self-hosting", "Self-hosting", "Review sst.config.ts for the AWS and Cloudflare resources. Run pnpm nf doctor --tier hosted --json to check access. The local mock needs no cloud credentials."],
      ] as const).map(([id, title, text]) => <AccordionItem key={id} id={id} value={id}>
        <AccordionTrigger>{title}</AccordionTrigger><AccordionContent>{text}</AccordionContent>
      </AccordionItem>)}
    </Accordion>
  </article>;
}
