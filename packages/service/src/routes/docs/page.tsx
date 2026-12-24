import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { CodeBlock } from "@/components/ui/code-block";
import { Separator } from "@/components/ui/separator";
import { TableCell, TableRow } from "@/components/ui/table";
import { DataTable, Panel } from "@/layout";
import { exampleObservation } from "../../cloudflare/store";

const quickstart = `const response = await fetch("/api/observe", {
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
    <p class="eyebrow">Docs // Preview</p>
    <h1>Quickstart</h1>
    <p>Run this request from the local preview. The mock gateway simulates a BTC/USD observation.</p>
    <Panel title="POST /api/observe">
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
        ["policy", "Policy & Source Guards", "Set the HTTPS request, extraction program, output types and time limit. The sample returns a uint128 price scaled by 10⁸ and a uint64 trade time. Its guards reject trades over 30 seconds old at collection."],
        ["history", "History Pagination", "Call GET /api/history with policyHash, from, to and limit. Use Unix milliseconds. The range excludes to. Pass nextCursor as cursor with the same parameters until nextCursor is null."],
        ["verification", "Verification", "Fetch GET /api/sessions/{keyHash}. Use verifyLive with the original observedAfterMs cutoff. Use verifyHistory for each archived receipt. Reject a missing registration proof. Never retry a failed live check as history."],
        ["self-hosting", "Self-hosting", "Review sst.config.ts for the AWS and Cloudflare resources. Run pnpm nf doctor --tier hosted --json to check access. The local mock needs no cloud credentials."],
      ] as const).map(([id, title, text]) => <AccordionItem key={id} id={id} value={id}>
        <AccordionTrigger>{title}</AccordionTrigger><AccordionContent>{text}</AccordionContent>
      </AccordionItem>)}
    </Accordion>
  </article>;
}
