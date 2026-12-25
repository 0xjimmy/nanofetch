import { useId, useState } from "preact/hooks";
import { ChevronDown, ChevronLeft, ChevronRight } from "@/lib/icons";
import { decodePayload, type ObservationResult, type Policy, type PublicFeedValue, type TrackedFeed } from "@nanofetch/sdk";
import { Button } from "@/components/ui/button";
import { CodeBlock } from "@/components/ui/code-block";
import { Empty, EmptyTitle } from "@/components/ui/empty";
import { Pagination, PaginationContent, PaginationItem } from "@/components/ui/pagination";
import { TableCell, TableRow } from "@/components/ui/table";
import { browserClient, DataTable, formatValue, PublicBadge } from "@/layout";
import type { FeedHistory } from "./data";
import { ObservedTime } from "./shared";

type Props = { feed: TrackedFeed; policy: Policy; history: FeedHistory; mock: boolean };
type RowProps = Omit<Props, "history"> & { row: PublicFeedValue };

function Proof({ feed, row, mock }: Omit<RowProps, "policy">) {
  const [receipt, setReceipt] = useState<ObservationResult | "loading" | "failed" | null>(null);

  // Paid history is separate from the public projection. Only the local simulator
  // can request a sample receipt here, and only after an explicit button press.
  async function loadReceipt() {
    if (!mock || receipt === "loading") return;
    setReceipt("loading");
    try {
      const from = row.observedAtMs;
      const { items } = await browserClient().getHistory({ policyHash: feed.policyHash, from, to: from + 1, limit: 1 });
      const result = items[0];
      if (!result || result.observedAtMs !== from || result.payload !== row.payload) throw new Error("Observation mismatch");
      setReceipt(result);
    } catch {
      setReceipt("failed");
    }
  }

  return <div class="min-w-0 space-y-2">
    <h3 class="eyebrow">Proof</h3>
    {receipt && typeof receipt === "object" ? <>
      <p>The SDK checked this mock signature. The local session has no registration proof.</p>
      <CodeBlock label="Mock receipt" code={JSON.stringify(receipt, null, 2)} size="sm" wrap />
    </> : <>
      <p>The public feed does not include a signature or registration proof.</p>
      {mock ? <Button type="button" size="sm" variant="outline" disabled={receipt === "loading"} onClick={loadReceipt}>
        {receipt === "loading" ? "Loading…" : "Load mock receipt"}
      </Button> : <a href={"/playground?policyHash=" + feed.policyHash} class="link">Request a signed receipt in Builder</a>}
      {receipt === "failed" && <p role="alert">Could not verify a matching receipt. Try again.</p>}
    </>}
  </div>;
}

function Observation({ feed, policy, row, mock }: RowProps) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const { tradeTimeMs, price } = decodePayload(row.payload);
  return <>
    <TableRow class="relative isolate" data-state={open ? "selected" : undefined}>
      <TableCell>
        <Button variant="link" size="sm" type="button" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(!open)}
          class="h-auto px-0 py-0 after:absolute after:inset-0 after:z-10">
          <ChevronDown class={"size-4 " + (open ? "rotate-180" : "")} aria-hidden="true" />
          <span class="sr-only">Observation details for </span><ObservedTime ms={row.observedAtMs} />
        </Button>
      </TableCell>
      <TableCell>{formatValue(feed, row)}</TableCell>
      <TableCell>{feed.source}</TableCell>
      <TableCell>{tradeTimeMs}</TableCell>
      <TableCell><PublicBadge /></TableCell>
    </TableRow>
    {open && <TableRow>
      <TableCell colSpan={5} id={id} class="bg-muted/40 whitespace-normal">
        <div class="grid w-0 min-w-full gap-5 py-2 font-sans text-sm wrap-anywhere @3xl:grid-cols-3">
          <div class="min-w-0 space-y-2">
            <h3 class="eyebrow">Configured call</h3>
            <CodeBlock code={JSON.stringify(policy.transport, null, 2)} size="sm" wrap />
          </div>
          <div class="min-w-0 space-y-2">
            <h3 class="eyebrow">Result</h3>
            <p>{formatValue(feed, row)} · <ObservedTime ms={row.observedAtMs} /></p>
            <CodeBlock label="Decoded fields" code={JSON.stringify({ price: price.toString(), tradeTimeMs }, null, 2)} size="sm" wrap />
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
  const [loaded, setLoaded] = useState(() => pages(history.items));
  const [cursor, setCursor] = useState(history.nextCursor);
  const [page, setPage] = useState(0);
  const [status, setStatus] = useState<"idle" | "loading" | "failed">("idle");
  const rows = loaded[page];
  const busy = status === "loading";

  async function next() {
    if (busy) return;
    if (page + 1 < loaded.length) {
      setPage(page + 1);
      return;
    }
    if (!cursor) return;
    setStatus("loading");
    try {
      const result = await browserClient().getFeedHistory(feed.policyHash, { ...history.query, cursor });
      setCursor(result.nextCursor);
      if (result.items.length) {
        setLoaded([...loaded, ...pages(result.items)]);
        setPage(page + 1);
      }
      setStatus("idle");
    } catch {
      setStatus("failed");
    }
  }

  return <section id="observations" class="@container min-w-0 space-y-4">
    <div class="actions justify-between">
      <h2>03 // Recent public observations</h2>
      {rows && <Pagination aria-label="Observation pages" class="mx-0 w-auto">
        <PaginationContent>
          <PaginationItem><Button type="button" variant="outline" size="sm" disabled={busy || page === 0}
            onClick={() => { setStatus("idle"); setPage(page - 1); }}>
            <ChevronLeft aria-hidden="true" />Previous
          </Button></PaginationItem>
          <PaginationItem class="px-2 font-mono text-xs" aria-live="polite">
            Page {page + 1}{!cursor && " of " + loaded.length}
          </PaginationItem>
          <PaginationItem><Button type="button" variant="outline" size="sm"
            disabled={busy || (!cursor && page + 1 === loaded.length)} onClick={next}>
            {busy ? "Loading…" : "Next"}<ChevronRight aria-hidden="true" />
          </Button></PaginationItem>
        </PaginationContent>
      </Pagination>}
    </div>
    {status === "failed" && <p role="alert">Could not load more observations. Select Next to retry.</p>}
    {rows ? <DataTable headings={["Observed at", "Value", "Source", "Trade time (ms)", "Status"]}>
      {rows.map((row, index) => <Observation key={row.observedAtMs + "-" + index} feed={feed} policy={policy} row={row} mock={mock} />)}
    </DataTable> : <Empty><EmptyTitle>No saved observations in this range.</EmptyTitle></Empty>}
  </section>;
}
