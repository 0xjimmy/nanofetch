import { batch, useSignal } from "@preact/signals";
import { useId } from "preact/hooks";
import { ChevronDown, ChevronLeft, ChevronRight } from "@/lib/icons";
import { type Policy, type PublicFeedValue, type TrackedFeed } from "@nanofetch/sdk";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CodeBlock } from "@/components/ui/code-block";
import { Empty, EmptyTitle } from "@/components/ui/empty";
import { Pagination, PaginationContent, PaginationItem } from "@/components/ui/pagination";
import { TableCell, TableRow } from "@/components/ui/table";
import { browserClient, DataTable } from "@/layout";
import { formatValue, reading as decodeReading, sourceName } from "../../feed-meta";
import type { FeedHistory } from "./data";
import { ObservedTime } from "./shared";

type Props = { feed: TrackedFeed; policy: Policy; history: FeedHistory; pending: boolean };
type RowProps = Omit<Props, "history" | "pending"> & { row: PublicFeedValue };

function Observation({ feed, policy, row }: RowProps) {
  const open = useSignal<boolean | null>(null);
  const id = useId();
  const { value, decoded } = decodeReading(row.payload, feed);
  const reading = formatValue(feed.label, value);
  return <>
    <TableRow class="observation-row relative isolate" data-state={open.value ? "selected" : undefined}>
      <TableCell>
        <Button variant="link" size="sm" type="button" aria-expanded={!!open.value} aria-controls={id}
          onClick={() => { open.value = !open.value; }}
          class="h-auto px-0 py-0 after:absolute after:inset-0 after:z-10">
          <ChevronDown class={"size-4 motion-safe:transition-transform " + (open.value ? "rotate-180" : "")} aria-hidden="true" />
          <span class="sr-only">Observation details for </span><ObservedTime ms={row.observedAtMs} />
        </Button>
      </TableCell>
      <TableCell>{reading}</TableCell>
      <TableCell><Badge variant="secondary">{sourceName(feed)}</Badge></TableCell>
      <TableCell>{feed.schema[0]?.name}</TableCell>
    </TableRow>
    <TableRow class="border-0" aria-hidden={!open.value}>
      <TableCell colSpan={4} id={id} class="bg-muted/40 py-0! whitespace-normal">
        <div inert={!open.value} class={"grid motion-safe:transition-[grid-template-rows,opacity] motion-safe:duration-200 " +
          (open.value ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0")}>
          <div class="min-h-0 overflow-hidden">
            {open.value !== null && <div class="grid w-0 min-w-full gap-5 py-4 font-sans text-sm wrap-anywhere @3xl:grid-cols-3">
              <div class="min-w-0 space-y-2">
                <h3 class="eyebrow">Configured call</h3>
                <CodeBlock label="request.json" language="json" code={JSON.stringify(policy.transport, null, 2)} size="sm" wrap />
              </div>
              <div class="min-w-0 space-y-2">
                <h3 class="eyebrow">Result</h3>
                <p>{reading} · <ObservedTime ms={row.observedAtMs} /></p>
                <CodeBlock label="decoded.json" language="json" code={JSON.stringify(decoded, null, 2)} size="sm" wrap />
                <CodeBlock label="Raw payload" code={row.payload} size="sm" wrap />
              </div>
              <div class="min-w-0 space-y-2">
                <h3 class="eyebrow">Signed receipt</h3>
                <p class="muted">Request a hardware-signed Nitro receipt for this policy in Builder or via the SDK.</p>
                <a href={"/playground?policyHash=" + feed.policyHash} class="link">Open this policy in Builder</a>
              </div>
            </div>}
          </div>
        </div>
      </TableCell>
    </TableRow>
  </>;
}

function pages(items: PublicFeedValue[]) {
  const result: PublicFeedValue[][] = [];
  for (let i = 0; i < items.length; i += 10) result.push(items.slice(i, i + 10));
  return result;
}

export function Observations({ feed, policy, history, pending }: Props) {
  // Keep the cursor and its original time window together while the reader inspects a row.
  const pinned = useSignal<FeedHistory | null>(null);
  const snapshot = pinned.value ?? history;
  const extra = useSignal<PublicFeedValue[][]>([]);
  const cursor = useSignal<string | null | undefined>(undefined);
  const nextCursor = cursor.value === undefined ? snapshot.nextCursor : cursor.value;
  const loaded = [...pages(snapshot.items), ...extra.value];
  const page = useSignal(0);
  const status = useSignal<"idle" | "loading" | "failed">("idle");
  const rows = loaded[page.value];
  const busy = status.value === "loading";

  async function next() {
    if (busy) return;
    pinned.value = snapshot;
    if (page.value + 1 < loaded.length) {
      page.value += 1;
      return;
    }
    if (!nextCursor) return;
    status.value = "loading";
    try {
      const result = await browserClient().getFeedHistory(feed.policyHash, { ...snapshot.query, cursor: nextCursor });
      batch(() => {
        cursor.value = result.nextCursor;
        if (result.items.length) {
          extra.value = [...extra.value, ...pages(result.items)];
          page.value += 1;
        }
        status.value = "idle";
      });
    } catch {
      status.value = "failed";
    }
  }

  return <section id="observations" aria-busy={pending} inert={pending}
    class={"@container min-w-0 space-y-4 motion-safe:transition-opacity " + (pending ? "opacity-60" : "opacity-100")}>
    <div class="actions justify-between">
      <h2>Recent observations</h2>
      {pinned.value && snapshot.items[0]?.observedAtMs !== history.items[0]?.observedAtMs &&
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => batch(() => {
          pinned.value = null;
          extra.value = [];
          cursor.value = undefined;
          page.value = 0;
          status.value = "idle";
        })}>Show latest</Button>}
      {rows && (loaded.length > 1 || nextCursor) && <Pagination aria-label="Observation pages" class="mx-0 w-auto">
        <PaginationContent>
          <PaginationItem><Button type="button" variant="outline" size="sm" disabled={busy || page.value === 0}
            onClick={() => batch(() => { status.value = "idle"; page.value -= 1; })}>
            <ChevronLeft aria-hidden="true" />Previous
          </Button></PaginationItem>
          <PaginationItem class="px-2 font-mono text-xs" aria-live="polite">
            Page {page.value + 1}{!nextCursor && " of " + loaded.length}
          </PaginationItem>
          <PaginationItem><Button type="button" variant="outline" size="sm"
            disabled={busy || (!nextCursor && page.value + 1 === loaded.length)} onClick={next}>
            {busy ? "Loading…" : "Next"}<ChevronRight aria-hidden="true" />
          </Button></PaginationItem>
        </PaginationContent>
      </Pagination>}
    </div>
    {status.value === "failed" && <Alert variant="destructive"><AlertDescription>Could not load more observations. Select Next to retry.</AlertDescription></Alert>}
    {rows ? <div onFocusIn={() => { pinned.value = snapshot; }} onClick={() => { pinned.value = snapshot; }}>
      <DataTable headings={["Observed at", "Value", "Source", "Output"]}>
        {rows.map((row, index) => <Observation
          key={row.observedAtMs === rows[index - 1]?.observedAtMs ? row.observedAtMs + "-" + index : row.observedAtMs}
          feed={feed} policy={policy} row={row} />)}
      </DataTable>
    </div> : <Empty><EmptyTitle>No saved observations in this range.</EmptyTitle></Empty>}
  </section>;
}
