import { useEffect, useState } from "preact/hooks";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CodeBlock } from "@/components/ui/code-block";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { exampleObservation, examplePolicy } from "../../cloudflare/store";
import { parseMockPolicy, timestamp } from "../api/validation";
import {
  createNanoFetchClient, hashPolicy, parseHistoryPage, parseObservation, readApiResponse, type ObserveRequest,
  type Policy, type PublicFeedValue, type SessionRecord, type TrackedFeed, type VerificationOutcome,
} from "@nanofetch/sdk";
import { browserClient, formatDecodedValue, formatValue, Panel, PublicBadge, schemaText } from "@/layout";
import type { VerifyRequest } from "./verifier.worker";

export type Action = "live" | "history" | "example";

function checkReceipt(worker: Worker, request: VerifyRequest) {
  return new Promise<VerificationOutcome>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("The verifier timed out.")), 10_000);
    worker.onerror = () => {
      clearTimeout(timeout);
      reject(new Error("The browser could not run the verifier."));
    };
    worker.onmessage = ({ data }: MessageEvent<{ id: string; outcome: VerificationOutcome }>) => {
      if (data.id !== request.id) return;
      clearTimeout(timeout);
      resolve(data.outcome);
    };
    worker.postMessage(request);
  });
}

async function purchase(baseUrl: string, action: "live" | "history", input: ObserveRequest, policyHash: string, payment: string) {
  const id = crypto.randomUUID();
  const headers = new Headers({ "Idempotency-Key": id });
  if (payment === "x402") headers.set("Payment-Signature", "mock-" + id);
  else if (payment === "MPP") headers.set("Authorization", "Payment mock-" + id);
  else headers.set("X-API-Key", "mock-local");

  const range = new URLSearchParams({ policyHash, from: "1", to: String(Date.now() + 1), limit: "5" });
  const history = action === "history";
  if (!history) headers.set("Content-Type", "application/json");
  const response = await fetch(new URL(history ? "/api/history?" + range : "/api/observe", baseUrl), {
    headers, redirect: "error", ...(!history && { method: "POST", body: JSON.stringify(input) }),
  });
  const data = await readApiResponse(response);
  return history ? parseHistoryPage(data, parseObservation).items : [parseObservation(data)];
}

interface RequestOptions {
  action: Action;
  input: ObserveRequest;
  payment: string;
  verifierUrl: string;
  baseUrl?: string;
}

export async function requestReceipts({ action, input, payment, verifierUrl, baseUrl = location.origin }: RequestOptions) {
  const policyHash = action === "example" ? exampleObservation.request.policyHash : input.policyHash ?? await hashPolicy(input.policy);
  const receipts = action === "example" ? [exampleObservation.result] : await purchase(baseUrl, action, input, policyHash, payment);
  const api = createNanoFetchClient({ baseUrl });
  const sessions = new Map<string, SessionRecord>();
  const worker = new Worker(verifierUrl, { type: "module" });
  const rows = [];
  try {
    for (const result of receipts) {
      const session = sessions.get(result.keyHash) ?? await api.getSession(result.keyHash);
      sessions.set(result.keyHash, session);
      const outcome = await checkReceipt(worker, {
        id: crypto.randomUUID(), policyHash, session, result,
        ...(action === "live" ? { mode: "live", limits: { observedAfterMs: input.observedAfterMs } } : { mode: "history" }),
      });
      if (!outcome.ok) throw new Error(outcome.error);
      rows.push({ observedAtMs: result.observedAtMs, ...outcome.values });
    }
    return rows;
  } finally {
    worker.terminate();
  }
}

type Props = { feeds: TrackedFeed[]; initialHash: string; cutoff: number; customUrl: string; verifierUrl: string };
type Preview = { hash: string; policy: Policy; latest: PublicFeedValue };
type Result =
  | { kind: "idle" | "pending" }
  | { kind: "error"; message: string }
  | { kind: "checked"; live: boolean; rows: Awaited<ReturnType<typeof requestReceipts>> };

function Results({ result, feed }: { result: Result; feed: TrackedFeed | undefined }) {
  if (result.kind === "error") return <Alert variant="destructive">
    <AlertTitle>Rejected</AlertTitle><AlertDescription>{result.message}</AlertDescription>
  </Alert>;
  if (result.kind === "checked") return <>
    {result.rows.length === 0 ? <p>No archived observations.</p> : <>
      <Badge class="bg-emerald-800 text-white">{result.live ? "Mock live verified" : "Mock historical"}</Badge>
      {result.rows.map(row => <dl key={row.observedAtMs} class="grid grid-cols-[auto_1fr] gap-x-3 border-t pt-3 font-mono text-xs">
        <dt>Signed observedAtMs</dt><dd>{row.observedAtMs}</dd>
        <dt>ABI value</dt><dd>{formatDecodedValue(feed, row.priceUsd)}</dd>
        <dt>ABI tradeTimeMs</dt><dd>{row.tradeTimeMs}</dd>
      </dl>)}
    </>}
  </>;
  return <p class="muted">{result.kind === "pending" ? "Checking receipts…" : "Request a receipt to run the browser verifier."}</p>;
}

export default function Playground({ feeds, initialHash, cutoff, customUrl, verifierUrl }: Props) {
  const [hash, setHash] = useState(initialHash);
  const [tab, setTab] = useState(customUrl ? "custom" : "tracked");
  const [json, setJson] = useState(JSON.stringify({
    ...examplePolicy, transport: { ...examplePolicy.transport, url: customUrl || examplePolicy.transport.url },
  }, null, 2));
  const [time, setTime] = useState(String(cutoff));
  const [payment, setPayment] = useState("API key");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [failed, setFailed] = useState(false);
  const [result, setResult] = useState<Result>({ kind: "idle" });
  const busy = result.kind === "pending";
  const custom = tab === "custom";
  const selectedFeed = custom ? undefined : feeds.find(feed => feed.policyHash === hash);

  useEffect(() => {
    if (custom) return;
    let active = true;
    const api = browserClient();
    setFailed(false);
    Promise.all([api.getPolicy(hash), api.getFeedLatest(hash)]).then(([policy, latest]) => {
      if (active) setPreview({ hash, policy, latest });
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [hash, custom]);

  function reset() { setResult({ kind: "idle" }); }
  async function run(action: Action) {
    setResult({ kind: "pending" });
    try {
      const observedAfterMs = action === "live" ? timestamp(Number(time)) : cutoff;
      const input = custom && action !== "example"
        ? { policy: parseMockPolicy(json), observedAfterMs }
        : { policyHash: hash, observedAfterMs };
      const rows = await requestReceipts({ action, input, payment, verifierUrl });
      setResult({ kind: "checked", live: action === "live", rows });
    } catch (error) {
      setResult({ kind: "error", message: error instanceof Error ? error.message : "The request failed." });
    }
  }

  return <section class="section">
    <p class="eyebrow">Playground // Guided builder</p><h1>Build and verify an observation</h1>
    <div class="split">
      <Panel title="01 // Choose a policy">
        <Tabs value={tab} onValueChange={next => { reset(); setTab(next); }}>
          <TabsList aria-label="Policy source">
            <TabsTrigger disabled={busy} value="tracked">Tracked feed</TabsTrigger>
            <TabsTrigger disabled={busy} value="custom">Custom Policy</TabsTrigger>
          </TabsList>
          <TabsContent value="tracked" class="space-y-4 pt-2">
            <Field>
              <FieldLabel for="feed">Feed</FieldLabel>
              <NativeSelect id="feed" value={hash} disabled={busy} onChange={event => { reset(); setHash(event.currentTarget.value); }}>
                {feeds.map(feed => <option key={feed.policyHash} value={feed.policyHash}>{feed.label}</option>)}
              </NativeSelect>
            </Field>
            {failed ? <Alert>Public preview unavailable.</Alert> : preview?.hash === hash ? <>
              <PublicBadge />
              <p class="font-mono text-sm">{selectedFeed ? formatValue(selectedFeed, preview.latest) : preview.latest.payload} · observedAtMs {preview.latest.observedAtMs}</p>
              <CodeBlock label="policy.json" code={JSON.stringify(preview.policy, null, 2)} collapsible size="sm" wrap />
            </> : <p class="muted">Loading public preview…</p>}
          </TabsContent>
          <TabsContent value="custom" class="space-y-3 pt-2">
            <Field>
              <FieldLabel for="policy">Custom Policy JSON</FieldLabel>
              <Textarea id="policy" rows={13} class="font-mono text-xs" disabled={busy} value={json}
                onInput={event => { reset(); setJson(event.currentTarget.value); }} />
            </Field>
            <p class="muted">The mock accepts only the example policy. Change the asset in the oracle.example URL to test a new feed. Request a live result before history.</p>
          </TabsContent>
        </Tabs>
        <p class="eyebrow">Mock output schema</p>
        <code class="block text-xs">{schemaText(examplePolicy.program.outputs)}</code>
        <Field>
          <FieldLabel for="cutoff">observedAfterMs · Unix ms</FieldLabel>
          <Input id="cutoff" type="number" min="1" value={time} disabled={busy}
            onInput={event => { reset(); setTime(event.currentTarget.value); }} />
        </Field>
        <p class="muted">The signed observation time must be later than this cutoff. History has no live cutoff.</p>
      </Panel>
      <div class="min-w-0 space-y-5">
        <Panel title="02 // Access and payment">
          <Field>
            <FieldLabel for="payment">Mock payment method</FieldLabel>
            <NativeSelect id="payment" value={payment} disabled={busy} onChange={event => setPayment(event.currentTarget.value)}>
              <option>API key</option><option>x402</option><option>MPP</option>
            </NativeSelect>
          </Field>
          <p class="muted">Mock terms · $0.002 per live result · $0.005 per history page (up to 5 rows). No money changes hands.</p>
          <div class="actions">
            <Button type="button" disabled={busy} onClick={() => run("live")}>Request live observation</Button>
            <Button type="button" variant="outline" disabled={busy} onClick={() => run("history")}>Get paid history</Button>
          </div>
        </Panel>
        <Panel title="03 // Browser verifier">
          <div aria-live="polite" class="space-y-3"><Results result={result} feed={selectedFeed} /></div>
          <p class="muted">The worker checks mock receipts only. The example registration omits its proof. Test it to see the rejection.</p>
          <Button type="button" variant="secondary" disabled={busy} onClick={() => run("example")}>Test incomplete registration</Button>
        </Panel>
      </div>
    </div>
  </section>;
}
