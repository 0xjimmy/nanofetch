import { batch, useSignal } from "@preact/signals";
import { useRef } from "preact/hooks";
import { ArrowLeft } from "@/lib/icons";
import { FeedGlyph } from "@/components/feed-glyph";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { CodeBlock } from "@/components/ui/code-block";
import { CopyButton } from "@/components/ui/copy-button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { browserClient, Panel, schemaText } from "@/layout";
import { formatValue } from "../../feed-meta";
import { feedNumber, loadHistory, type FeedHistory, type loadFeedDetail } from "./data";
import History from "./history";
import { Observations } from "./observations";
import { ObservedTime, UseFeed } from "./shared";

type DetailProps = Awaited<ReturnType<typeof loadFeedDetail>> & { initialCandles: boolean };
type FeedPolicy = Pick<DetailProps, "feed" | "policy">;

function shortHash(hash: string) {
  return hash.length > 18 ? hash.slice(0, 10) + "…" + hash.slice(-6) : hash;
}

function PolicyDialog({ feed, policy }: FeedPolicy) {
  return <Dialog>
    <DialogTrigger variant="outline">View policy</DialogTrigger>
    <DialogContent dialogClassName="max-w-2xl h-[min(36rem,85dvh)] overflow-hidden" class="flex h-full min-h-0 flex-col gap-5 overflow-hidden sm:p-6">
      <DialogHeader class="shrink-0 pr-7">
        <DialogTitle>{feed.label} policy</DialogTitle>
        <DialogDescription class="break-all font-mono text-xs">{feed.policyHash}</DialogDescription>
      </DialogHeader>
      <Tabs defaultValue="call" class="min-h-0 min-w-0 flex-1 gap-4">
        <TabsList aria-label="Feed policy" class="w-full shrink-0">
          <TabsTrigger value="call">Call</TabsTrigger>
          <TabsTrigger value="policy">Policy</TabsTrigger>
          <TabsTrigger value="schema">Output schema</TabsTrigger>
        </TabsList>
        <TabsContent value="call" class="flex min-h-0 flex-col">
          <CodeBlock label="request.json" language="json" code={JSON.stringify(policy.transport, null, 2)} size="sm" wrap class="min-h-0 flex-1" />
        </TabsContent>
        <TabsContent value="policy" class="flex min-h-0 flex-col">
          <CodeBlock label="policy.json" language="json" code={JSON.stringify(policy, null, 2)} size="sm" wrap class="min-h-0 flex-1" />
        </TabsContent>
        <TabsContent value="schema" class="flex min-h-0 flex-col">
          <CodeBlock label="schema.json" language="json" code={JSON.stringify(feed.schema, null, 2)} size="sm" wrap class="min-h-0 flex-1" />
        </TabsContent>
      </Tabs>
    </DialogContent>
  </Dialog>;
}

function Receipt({ feed, policy, reading }: FeedPolicy & { reading: DetailProps["latest"] }) {
  return <aside id="receipt" class="min-w-0 lg:col-span-4">
    <Panel title="Feed policy">
      <dl class="grid grid-cols-[auto_1fr] gap-3 text-sm">
        <dt class="text-muted-foreground">Category</dt><dd>{feed.category}</dd>
        <dt class="text-muted-foreground">Source</dt><dd class="break-all">{feed.source}</dd>
        <dt class="text-muted-foreground">Policy hash</dt><dd class="min-w-0"><code class="break-all text-xs" title={feed.policyHash}>{shortHash(feed.policyHash)}</code></dd>
        {reading && <><dt class="text-muted-foreground">Observed</dt><dd><ObservedTime ms={reading.observedAtMs} /></dd></>}
        <dt class="text-muted-foreground">Output</dt><dd class="min-w-0"><code class="break-all">{schemaText(feed.schema)}</code></dd>
        <dt class="text-muted-foreground">Interval</dt><dd>{feed.intervalSeconds} s</dd>
        <dt class="text-muted-foreground">Timeout</dt><dd>{policy.time.maxRequestDurationMs} ms</dd>
      </dl>
      <p class="muted border-t pt-4">Public values are unsigned. Use Builder for signed receipts.</p>
    </Panel>
  </aside>;
}

export default function FeedDetail({ feed, policy, latest, history, initialCandles }: DetailProps) {
  const current = useSignal(history);
  const pending = useSignal<FeedHistory["range"] | null>(null);
  const failed = useSignal(false);
  const request = useRef(0);
  const lastReading = useSignal(latest);
  const reading = lastReading.value;

  async function selectRange(range: FeedHistory["range"]) {
    if (range === pending.value) return;
    const id = ++request.current;
    if (range === current.value.range) {
      batch(() => { failed.value = false; pending.value = null; });
      return;
    }
    batch(() => { failed.value = false; pending.value = range; });
    try {
      const result = await loadHistory(browserClient(), feed.policyHash, range, path => fetch(path, { cache: "no-store" }));
      if (id === request.current) batch(() => {
        current.value = result;
        lastReading.value = result.items[0] ?? lastReading.value;
        pending.value = null;
      });
    } catch {
      if (id === request.current) batch(() => { failed.value = true; pending.value = null; });
    }
  }

  return <section class="section" id="feed">
    <a class="link inline-flex items-center gap-2" href="/feeds"><ArrowLeft aria-hidden="true" class="size-4" />Curated Feeds</a>
    <header data-rail-start class="flex flex-wrap items-center justify-between gap-4">
      <div class="flex min-w-0 items-center gap-4">
        <FeedGlyph feed={feed} class="size-18 sm:size-24" />
        <div class="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-1">
          <h1 class="wrap-anywhere">{feed.label}</h1>
          {reading && <strong class="font-mono text-lg break-all sm:text-2xl">{formatValue(feed.label, feedNumber(reading, feed))}</strong>}
        </div>
      </div>
      <div class="actions">
        <CopyButton value={feed.policyHash} label="Copy policy hash" size="default" variant="outline" />
        <PolicyDialog feed={feed} policy={policy} />
        <UseFeed feed={feed} primary />
      </div>
    </header>
    <div class="grid items-start gap-6 lg:grid-cols-12">
      <div id="history" class="min-w-0 space-y-4 lg:col-span-8">
        <History feed={feed} history={current.value} initialCandles={initialCandles} pending={pending.value} onRange={selectRange} />
        {failed.value && <Alert variant="destructive"><AlertDescription>Could not load this range. Select it again to retry.</AlertDescription></Alert>}
      </div>
      <Receipt feed={feed} policy={policy} reading={reading} />
    </div>
    <Observations key={current.value.range} pending={!!pending.value} feed={feed} history={current.value} policy={policy} />
  </section>;
}
