import { batch, useSignal } from "@preact/signals";
import { useId } from "preact/hooks";
import { ChevronDown, ChevronLeft, ChevronRight } from "@/lib/icons";
import { decodePayload, type ObservationResult, type Policy, type PublicFeedValue, type TrackedFeed } from "@nanofetch/sdk";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { CodeBlock } from "@/components/ui/code-block";
import { Empty, EmptyTitle } from "@/components/ui/empty";
import { Pagination, PaginationContent, PaginationItem } from "@/components/ui/pagination";
import { TableCell, TableRow } from "@/components/ui/table";
import { browserClient, DataTable, formatValue } from "@/layout";
import type { FeedHistory } from "./data";
import { ObservedTime } from "./shared";

type Props = { feed: TrackedFeed; policy: Policy; history: FeedHistory; mock: boolean };
type RowProps = Omit<Props, "history"> & { row: PublicFeedValue };

function Proof({ feed, row, mock }: Omit<RowProps, "policy">) {
  const receipt = useSignal<ObservationResult | "loading" | "failed" | null>(null);
  const current = receipt.value;

  // Paid history is separate from the public projection. Only the local simulator
  // can request a sample receipt here, and only after an explicit button press.
  async function loadReceipt() {
    if (!mock || receipt.value === "loading") return;
    receipt.value = "loading";
    try {
      const from = row.observedAtMs;
      const { items } = await browserClient().getHistory({ policyHash: feed.policyHash, from, to: from + 1, limit: 1 });
      const result = items[0];
      if (!result || result.observedAtMs !== from || result.payload !== row.payload) throw new Error("Observation mismatch");
      receipt.value = result;
    } catch {
      receipt.value = "failed";
    }
  }

  return <div class="min-w-0 space-y-2">
    <h3 class="eyebrow">Proof</h3>
    {current && typeof current === "object" ? <>
      <p>Mock signature verified locally. No registration proof.</p>
      <CodeBlock label="receipt.json" language="json" code={JSON.stringify(current, null, 2)} size="sm" wrap />
    </> : <>
      <p>Unsigned public value.</p>
      {mock ? <Button type="button" size="sm" variant="outline" disabled={current === "loading"} onClick={loadReceipt}>
        {current === "loading" ? "Loading…" : "Load mock receipt"}
      </Button> : <a href={"/playground?policyHash=" + feed.policyHash} class="link">Request signed receipt in Builder</a>}
      {current === "failed" && <Alert variant="destructive"><AlertDescription>Could not verify a matching receipt. Try again.</AlertDescription></Alert>}
    </>}
  </div>;
}

function Observation({ feed, policy, row, mock }: RowProps) {
  const open = useSignal(false);
  const id = useId();
  const { tradeTimeMs, price } = decodePayload(row.payload);
  return <>
    <TableRow class="relative isolate" data-state={open.value ? "selected" : undefined}>
      <TableCell>
        <Button variant="link" size="sm" type="button" aria-expanded={open.value} aria-controls={open.value ? id : undefined}
          onClick={() => { open.value = !open.value; }}
          class="h-auto px-0 py-0 after:absolute after:inset-0 after:z-10">
          <ChevronDown class={"size-4 " + (open.value ? "rotate-180" : "")} aria-hidden="true" />
          <span class="sr-only">Observation details for </span><ObservedTime ms={row.observedAtMs} />
        </Button>
      </TableCell>
      <TableCell>{formatValue(feed, row)}</TableCell>
      <TableCell>{feed.source}</TableCell>
      <TableCell>{tradeTimeMs}</TableCell>
    </TableRow>
    {open.value && <TableRow>
      <TableCell colSpan={4} id={id} class="bg-muted/40 whitespace-normal">
        <div class="grid w-0 min-w-full gap-5 py-2 font-sans text-sm wrap-anywhere @3xl:grid-cols-3">
          <div class="min-w-0 space-y-2">
            <h3 class="eyebrow">Configured call</h3>
            <CodeBlock label="request.json" language="json" code={JSON.stringify(policy.transport, null, 2)} size="sm" wrap />
          </div>
          <div class="min-w-0 space-y-2">
            <h3 class="eyebrow">Result</h3>
            <p>{formatValue(feed, row)} · <ObservedTime ms={row.observedAtMs} /></p>
            <CodeBlock label="decoded.json" language="json" code={JSON.stringify({ price: price.toString(), tradeTimeMs }, null, 2)} size="sm" wrap />
            <CodeBlock label="Raw payload" code={row.payload} size="sm" wrap />
          </div>
          <Proof feed={feed} row={row} mock={mock} />
        </div>
      </TableCell>
    </TableRow>}
  </>;
}

function pages(items: PublicFeedValue[]) {
  const result: PublicFeedValue[][] = [];
  for (let i = 0; i < items.length; i += 10) result.push(items.slice(i, i + 10));
  return result;
}

export function Observations({ feed, policy, history, mock }: Props) {
  const loaded = useSignal<PublicFeedValue[][]>(pages(history.items));
  const cursor = useSignal(history.nextCursor);
  const page = useSignal(0);
  const status = useSignal<"idle" | "loading" | "failed">("idle");
  const rows = loaded.value[page.value];
  const busy = status.value === "loading";

  async function next() {
    if (busy) return;
    if (page.value + 1 < loaded.value.length) {
      page.value += 1;
      return;
    }
    if (!cursor.value) return;
    status.value = "loading";
    try {
      const result = await browserClient().getFeedHistory(feed.policyHash, { ...history.query, cursor: cursor.value });
      batch(() => {
        cursor.value = result.nextCursor;
        if (result.items.length) {
          loaded.value = [...loaded.value, ...pages(result.items)];
          page.value += 1;
        }
        status.value = "idle";
      });
    } catch {
      status.value = "failed";
    }
  }

  return <section id="observations" class="@container min-w-0 space-y-4">
    <div class="actions justify-between">
      <h2>Recent observations</h2>
      {rows && <Pagination aria-label="Observation pages" class="mx-0 w-auto">
        <PaginationContent>
          <PaginationItem><Button type="button" variant="outline" size="sm" disabled={busy || page.value === 0}
            onClick={() => batch(() => { status.value = "idle"; page.value -= 1; })}>
            <ChevronLeft aria-hidden="true" />Previous
          </Button></PaginationItem>
          <PaginationItem class="px-2 font-mono text-xs" aria-live="polite">
            Page {page.value + 1}{!cursor.value && " of " + loaded.value.length}
          </PaginationItem>
          <PaginationItem><Button type="button" variant="outline" size="sm"
            disabled={busy || (!cursor.value && page.value + 1 === loaded.value.length)} onClick={next}>
            {busy ? "Loading…" : "Next"}<ChevronRight aria-hidden="true" />
          </Button></PaginationItem>
        </PaginationContent>
      </Pagination>}
    </div>
    {status.value === "failed" && <Alert variant="destructive"><AlertDescription>Could not load more observations. Select Next to retry.</AlertDescription></Alert>}
    {rows ? <DataTable headings={["Observed at", "Value", "Source", "Trade time (ms)"]}>
      {rows.map((row, index) => <Observation key={row.observedAtMs + "-" + index} feed={feed} policy={policy} row={row} mock={mock} />)}
    </DataTable> : <Empty><EmptyTitle>No saved observations in this range.</EmptyTitle></Empty>}
  </section>;
}
