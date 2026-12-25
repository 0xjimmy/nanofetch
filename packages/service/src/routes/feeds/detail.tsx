import { useRef, useState } from "preact/hooks";
import { ArrowLeft } from "@/lib/icons";
import { FeedGlyph } from "@/components/feed-glyph";
import { CodeBlock } from "@/components/ui/code-block";
import { CopyButton } from "@/components/ui/copy-button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { browserClient, formatValue, Panel, PublicBadge, schemaText } from "@/layout";
import { loadHistory, type FeedHistory, type loadFeedDetail } from "./data";
import History from "./history";
import { Observations } from "./observations";
import { ObservedTime, UseFeed } from "./shared";

type DetailProps = Awaited<ReturnType<typeof loadFeedDetail>> & { initialCandles: boolean; mock: boolean };
type FeedPolicy = Pick<DetailProps, "feed" | "policy">;

function PolicyDialog({ feed, policy }: FeedPolicy) {
  return <Dialog>
    <DialogTrigger variant="outline">View policy</DialogTrigger>
    <DialogContent dialogClassName="max-w-2xl" class="gap-5 sm:p-6">
      <DialogHeader class="pr-7">
        <DialogTitle>{feed.label} policy</DialogTitle>
        <DialogDescription class="break-all font-mono text-xs">{feed.policyHash}</DialogDescription>
      </DialogHeader>
      <Tabs defaultValue="call" class="min-w-0 gap-4">
        <TabsList aria-label="Feed policy" class="w-full">
          <TabsTrigger value="call">Call</TabsTrigger>
          <TabsTrigger value="policy">Policy</TabsTrigger>
          <TabsTrigger value="schema">Output schema</TabsTrigger>
        </TabsList>
        <TabsContent value="call">
          <CodeBlock label="HTTP request" code={JSON.stringify(policy.transport, null, 2)} size="sm" wrap />
        </TabsContent>
        <TabsContent value="policy">
          <CodeBlock label="Policy JSON" code={JSON.stringify(policy, null, 2)} size="sm" wrap />
        </TabsContent>
        <TabsContent value="schema">
          <CodeBlock label="Output schema" code={JSON.stringify(feed.schema, null, 2)} size="sm" wrap />
        </TabsContent>
      </Tabs>
    </DialogContent>
  </Dialog>;
}

function Receipt({ feed, policy }: FeedPolicy) {
  return <aside id="receipt" class="min-w-0 lg:col-span-4">
    <Panel title="02 // Feed receipt">
      <dl class="grid grid-cols-[auto_1fr] gap-3 text-sm">
        <dt class="text-muted-foreground">Source</dt><dd class="break-all">{feed.source}</dd>
        <dt class="text-muted-foreground">Output</dt><dd class="min-w-0"><code class="break-all">{schemaText(feed.schema)}</code></dd>
        <dt class="text-muted-foreground">Interval</dt><dd>{feed.intervalSeconds} s</dd>
        <dt class="text-muted-foreground">Request limit</dt><dd>{policy.time.maxRequestDurationMs} ms</dd>
      </dl>
      <div class="space-y-2 border-t pt-4">
        <h3 class="eyebrow">Proof and verification</h3>
        <PublicBadge />
        <p class="muted">Public values have no receipt. Use Builder to request a signed observation.</p>
      </div>
    </Panel>
  </aside>;
}

export default function FeedDetail({ feed, policy, latest, history, initialCandles, mock }: DetailProps) {
  const [current, setCurrent] = useState(history);
  const [pending, setPending] = useState<FeedHistory["range"] | null>(null);
  const [failed, setFailed] = useState(false);
  const request = useRef(0);
  const reading = current.items[0] ?? latest;

  async function selectRange(range: FeedHistory["range"]) {
    if (range === pending) return;
    const id = ++request.current;
    setFailed(false);
    if (range === current.range) {
      setPending(null);
      return;
    }
    setPending(range);
    try {
      const result = await loadHistory(browserClient(), feed.policyHash, range);
      if (id === request.current) setCurrent(result);
    } catch {
      if (id === request.current) setFailed(true);
    } finally {
      if (id === request.current) setPending(null);
    }
  }

  return <section class="section" id="feed">
    <a class="link inline-flex items-center gap-2" href="/feeds"><ArrowLeft aria-hidden="true" class="size-4" />Feed collections</a>
    <header class="space-y-4">
      <p class="eyebrow break-all" data-rail-start>01 // {feed.category} · {feed.source}
        {reading && <> · Observed <ObservedTime ms={reading.observedAtMs} /></>}
      </p>
      <div class="flex flex-wrap items-center justify-between gap-4">
        <div class="flex min-w-0 items-center gap-4">
          <FeedGlyph feed={feed} class="size-18 sm:size-24" />
          <div class="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-1">
            <h1 class="wrap-anywhere">{feed.label}</h1>
            {reading && <strong class="font-mono text-lg break-all sm:text-2xl">{formatValue(feed, reading)}</strong>}
          </div>
        </div>
        <div class="actions">
          <CopyButton value={feed.policyHash} label="Copy feed ID" size="default" variant="outline" />
          <PolicyDialog feed={feed} policy={policy} />
          <UseFeed feed={feed} primary />
        </div>
      </div>
      <p class="muted">Policy hash <code class="break-all text-xs">{feed.policyHash}</code></p>
    </header>
    <div class="grid items-start gap-6 lg:grid-cols-12">
      <div id="history" class="min-w-0 lg:col-span-8">
        <History feed={feed} history={current} initialCandles={initialCandles} pending={pending} onRange={selectRange} />
        {failed && <p role="alert">Could not load this range. Select it again to retry.</p>}
      </div>
      <Receipt feed={feed} policy={policy} />
    </div>
    <Observations key={current.range} feed={feed} history={current} policy={policy} mock={mock} />
  </section>;
}
