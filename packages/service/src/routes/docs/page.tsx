import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { CodeBlock } from "@/components/ui/code-block";
import { TableCell, TableRow } from "@/components/ui/table";
import { DataTable } from "@/layout";

const request = `import { createNanoFetchClient, verifyLive } from "@nanofetch/sdk";

const api = createNanoFetchClient({
  baseUrl: "http://127.0.0.1:5173",
  apiKey: "mock-local"
});
const feeds = await api.getFeeds();
const feed = feeds.find(item => item.label === "ETH/USD");
if (!feed) throw new Error("Feed unavailable");

const observedAfterMs = Date.now() - 60_000;
const result = await api.observe({
  policyHash: feed.policyHash, observedAfterMs
});`;

const verification = `const session = await api.getSession(result.keyHash);
const check = verifyLive(result, session,
  feed.policyHash, { observedAfterMs });
if (!check.ok) throw new Error(check.error);
console.log(check.values.priceUsd);`;

type Chapter = {
  path: string;
  title: string;
  heading: string;
  intro: string;
  sections: { id: string; label: string; body: () => preact.ComponentChildren }[];
};

export const chapters: Chapter[] = [
  {
    path: "/docs", title: "Quickstart", heading: "Verify your first feed",
    intro: "Request a sample ETH/USD value. Inspect the receipt and check its age before you use the price.",
    sections: [
      { id: "request", label: "Sample request", body: () => <>
        <p>Run <code>pnpm dev</code> in the repository root. Run this example in the workspace with the local SDK.
          The mock accepts a 60-second age limit and charges no money.</p>
        <CodeBlock label="POST /api/observe" code={request} copyable={false} size="sm" wrap />
        <a class="link inline-block" href="/playground">Try the guided builder →</a>
      </> },
      { id: "payload", label: "Payload and receipt", body: () => <>
        <p>The result contains an ABI payload, the observation times, the session key hash and a signature.
          The gateway stores the registration proof with the session.</p>
        <CodeBlock label="Inspect the response" code="console.log(result);" copyable={false} />
        <p class="muted">The local verifier checks simulated receipts only. Public feed values have no receipt.</p>
      </> },
      { id: "verification", label: "Verification", body: () => <>
        <p>The SDK checks the receipt before <code>observe</code> returns. To repeat the check, use the same policy hash and cutoff.</p>
        <CodeBlock code={verification} label="verifyLive" size="sm" wrap copyable={false} />
      </> },
      { id: "freshness", label: "Stale result warning", body: () =>
        <Alert role="note">
          <AlertTitle>Check both timestamps</AlertTitle>
          <AlertDescription>Check the observation time again when you use the value. Check the source timestamp separately.
            A valid signature alone cannot tell you whether the price is current.</AlertDescription>
        </Alert> },
      { id: "deployments", label: "Verifier deployments", body: () =>
        <Accordion>
          <AccordionItem value="preview">
            <AccordionTrigger>Can I use a preview receipt in production?</AccordionTrigger>
            <AccordionContent>The preview uses sample data. Review the <a class="link" href="/docs/deployments">deployment and trust assumptions</a> before using a live feed.</AccordionContent>
          </AccordionItem>
        </Accordion> },
    ],
  },
  {
    path: "/docs/payments", title: "Payments", heading: "Pay for a request",
    intro: "The local gateway simulates payments. You can try each method in Builder without a charge.",
    sections: [
      { id: "access", label: "Access methods", body: () => <>
        <p>Use one method per request. Keep real API keys on your server.</p>
        <DataTable headings={["Method", "Request header"]}>
          {[["API key", "X-API-Key"], ["x402", "Payment-Signature"], ["MPP", "Authorization: Payment …"]].map(([method, header]) =>
            <TableRow key={method}><TableCell>{method}</TableCell><TableCell><code>{header}</code></TableCell></TableRow>)}
        </DataTable>
      </> },
      { id: "usage", label: "Usage", body: () => <p>One successful observation costs one unit. One page of signed history costs one unit, regardless of the row count. Public feed values are free.</p> },
      { id: "retries", label: "Retries", body: () => <p>Keep the same <code>Idempotency-Key</code> when you retry the same purchase. Use a new key if you change the request.</p> },
    ],
  },
  {
    path: "/docs/policy", title: "Policies and DSL", heading: "Define a feed policy",
    intro: "A policy defines the HTTPS call, extraction rules, output types and time limit.",
    sections: [
      { id: "transport", label: "HTTPS call", body: () => <p>Open a <a class="link" href="/feeds">feed</a> and select <strong>View policy</strong>. The Call tab shows the request method, URL, timeout and response limits.</p> },
      { id: "program", label: "Extraction rules", body: () => <>
        <p>The sample policy reads the trade time from the response. It rejects trades over 30 seconds old at collection.</p>
        <CodeBlock label="Sample time check" code="observedAtMs <= tradeTime + 30000" copyable={false} wrap />
      </> },
      { id: "identifier", label: "Policy hash", body: () => <p>Use <strong>Copy feed ID</strong> to get the policy hash. Send the hash or the full policy in the observation request. The SDK checks a stored policy against its hash.</p> },
    ],
  },
  {
    path: "/docs/schemas", title: "Schemas and ABI", heading: "Decode the payload",
    intro: "The output schema specifies the order and Solidity type of each field in the ABI payload.",
    sections: [
      { id: "fields", label: "Output fields", body: () => <p>The sample contains a <code>uint128</code> price scaled by 10⁸ followed by a <code>uint64</code> trade time in milliseconds. Decode the fields in that order.</p> },
      { id: "price", label: "Price scale", body: () => <p>For example, the value <code>400000100</code> represents <code>4.00000100</code>. Keep the integer value for calculations that require the full precision.</p> },
      { id: "times", label: "Timestamps", body: () => <p>The source supplies <code>tradeTimeMs</code>. The collector records <code>observedAtMs</code> separately. Check both times before using the price.</p> },
    ],
  },
  {
    path: "/docs/history", title: "History", heading: "Read saved observations",
    intro: "Choose public values for charts or signed history when you need receipts.",
    sections: [
      { id: "window", label: "Time range", body: () => <>
        <p>Use milliseconds. The range includes <code>from</code> and excludes <code>to</code>. Request up to 100 results per page.</p>
        <CodeBlock label="Public history" code="GET /api/feeds/{policyHash}/history?from={startMs}&to={endMs}&limit=100" wrap copyable={false} />
      </> },
      { id: "cursor", label: "Next page", body: () => <p>Send <code>nextCursor</code> as <code>cursor</code> with the same policy, range and limit. Stop when the gateway returns a null cursor.</p> },
      { id: "receipts", label: "Signed history", body: () => <p>Call <code>GET /api/history</code> with the policy hash and range. Check each receipt with <code>verifyHistory</code>. Historical verification does not establish the current price.</p> },
    ],
  },
  {
    path: "/docs/deployments", title: "Verifier deployments and trust assumptions", heading: "Choose a verifier",
    intro: "The preview uses simulated receipts. It does not publish production verifier addresses.",
    sections: [
      { id: "deployment", label: "Deployment", body: () => <p>Pin the expected deployment and policy before requesting live data. Check that the verifier uses the same deployment as the gateway.</p> },
      { id: "session", label: "Signing session", body: () => <p>Look up the signing session with the receipt’s <code>keyHash</code>. Two observations can use the same session. Check each receipt separately.</p> },
      { id: "trust", label: "Source trust", body: () => <p>A source can report an incorrect value. Review the source, policy and time limits before you rely on a result.</p> },
    ],
  },
  {
    path: "/docs/self-hosting", title: "Self-hosting", heading: "Run NanoFetch",
    intro: "Start with the local simulator. It requires no cloud credentials.",
    sections: [
      { id: "local", label: "Local preview", body: () => <>
        <CodeBlock label="Repository root" code="pnpm dev:service" copyable={false} />
        <p>Open <a class="link" href="/status">Service status</a> to check the gateway and collector.</p>
      </> },
      { id: "stack", label: "Hosted stack", body: () => <p>Review the AWS and Cloudflare resources in <code>sst.config.ts</code>. Check the deployment settings in <code>nanofetch.config.json</code>.</p> },
      { id: "access", label: "Access check", body: () => <>
        <p>Run the access check before deployment. Resolve any authentication errors before you continue.</p>
        <CodeBlock label="Hosted environment" code="pnpm nf doctor --tier hosted --json" copyable={false} wrap />
      </> },
    ],
  },
];

export function Docs({ chapter }: { chapter: Chapter }) {
  return <div class="-mx-5 grid sm:-mx-8 lg:-mx-16 lg:grid-cols-12">
    <aside class="border-b p-5 sm:p-8 lg:col-span-3 lg:border-r lg:border-b-0">
      <nav class="docs-index space-y-4" aria-label="Chapters">
        <h2 class="eyebrow">Chapters</h2>
        <ul class="space-y-3 text-sm">{chapters.map(({ path, title }, index) =>
          <li key={path}><a class="flex gap-2 hover:underline" href={path} aria-current={path === chapter.path ? "page" : undefined}>
            <span class="font-mono text-muted-foreground">{String(index + 1).padStart(2, "0")}</span>{title}
          </a></li>)}</ul>
      </nav>
    </aside>
    <article id={chapter.path.split("/")[2] ?? "quickstart"} class="docs-article min-w-0 space-y-8 px-5 py-10 sm:px-8 lg:col-span-6 lg:border-r">
      <p class="eyebrow">08 // Docs {chapter.title} · Sample data</p>
      <h1>{chapter.heading}</h1>
      <p>{chapter.intro}</p>
      {chapter.sections.map(({ id, label, body }) =>
        <section id={id} key={id} class="space-y-4 border-t pt-6"><h2>{label}</h2>{body()}</section>)}
    </article>
    <aside class="hidden p-8 lg:col-span-3 lg:block">
      <div class="docs-index space-y-6">
        <nav data-section-nav class="space-y-4" aria-label="On this page">
          <h2 class="eyebrow">On this page</h2>
          <ul class="space-y-3 text-sm">{chapter.sections.map(({ id, label }, index) =>
            <li key={id}><a class="block hover:underline" href={"#" + id} aria-current={index === 0 ? "location" : undefined}>{label}</a></li>)}</ul>
        </nav>
        <p class="muted border-t pt-4">V1 preview · The examples use local sample data.</p>
      </div>
    </aside>
  </div>;
}
