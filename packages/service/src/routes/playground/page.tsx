import { useState } from "preact/hooks";
import { ArrowLeft, Plus } from "@/lib/icons";
import { FeedPicker } from "@/components/feed-picker";
import { Editor } from "./editor";
import { customTemplate, feedTemplate, mockPolicy, previewTarget, trackedFeed, validateDraft, type Template } from "./draft";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel, FieldSet } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Stepper } from "@/components/ui/stepper";
import { Spinner } from "@/components/ui/spinner";
import { Integration } from "./integrate";
import { exampleObservation } from "../../cloudflare/store";
import { timestamp } from "../api/validation";
import {
  createNanoFetchClient, hashPolicy, parseHistoryPage, parseObservation, readApiResponse, type ObserveRequest,
  type Policy, type SessionRecord, type TrackedFeed, type VerificationOutcome,
} from "@nanofetch/sdk";
import { browserClient, formatDecodedValue, Panel, schemaText } from "@/layout";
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
      rows.push({ signature: result.signature, observedAtMs: result.observedAtMs, ...outcome.values });
    }
    return rows;
  } finally {
    worker.terminate();
  }
}

type Props = { feeds: TrackedFeed[]; initial: Template | null; cutoff: number; verifierUrl: string };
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
      <Badge>{result.live ? "Mock live verified" : "Mock historical"}</Badge>
      {result.rows.map(row => <dl key={row.observedAtMs} class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 border-t pt-3 font-mono text-xs [&_dd]:break-all">
        <dt>Signed observedAtMs</dt><dd>{row.observedAtMs}</dd>
        <dt>ABI value</dt><dd>{formatDecodedValue(feed, row.priceUsd)}</dd>
        <dt>ABI tradeTimeMs</dt><dd>{row.tradeTimeMs}</dd>
        <dt>Signature</dt><dd class="break-all">{row.signature}</dd>
      </dl>)}
    </>}
  </>;
  return <p class="muted">{result.kind === "pending" ? "Checking receipts…" : "Request a receipt to run the browser verifier."}</p>;
}

const steps = ["Choose", "Configure", "Access", "Integrate"] as const;
type Step = typeof steps[number];
const methods = [
  ["Public preview", "No key required for sample catalog reads."],
  ["API key", "Server only. Never expose a real key in client code."],
  ["x402", "View the sample cost before payment."],
  ["MPP", "Review the metered quote before approval."],
] as const;
export default function Playground({ feeds, initial, cutoff, verifierUrl }: Props) {
  const [step, setStep] = useState<Step>(initial ? "Configure" : "Choose");
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [template, setTemplate] = useState(() => initial ?? customTemplate(""));
  const [draft, setDraft] = useState(template.policy);
  const [unit, setUnit] = useState(() => previewTarget(template, draft)?.unit ?? "");
  const [raw, setRaw] = useState<string>();
  const [invalidJson, setInvalidJson] = useState(false);
  const [age, setAge] = useState("60");
  const [time, setTime] = useState("");
  const [payment, setPayment] = useState("Public preview");
  const [result, setResult] = useState<Result>({ kind: "idle" });
  const busy = result.kind === "pending";
  const selectedFeed = trackedFeed(template, draft);
  const hash = selectedFeed?.policyHash;
  const custom = !selectedFeed;
  const policy = custom ? mockPolicy(draft) : null;
  const supported = !custom || !!policy;
  const target = previewTarget(template, draft);
  const endpoint = URL.parse(draft.transport.url);
  const name = selectedFeed?.label ?? endpoint?.hostname ?? "Custom API";
  const error = invalidJson ? "Enter valid V1 policy JSON." : validateDraft(draft);
  const latest = selectedFeed && template.kind === "feed" ? template.latest : null;

  function reset() { setResult({ kind: "idle" }); }
  function change(next: Policy, nextUnit = unit) {
    reset();
    setDraft(next);
    setUnit(nextUnit);
    setRaw(undefined);
    setInvalidJson(false);
    setTime("");
  }
  function restore(source: Template) {
    setTemplate(source);
    change(source.policy, previewTarget(source, source.policy)?.unit ?? "");
    setAge("60");
    setPayment("Public preview");
  }
  async function choose(item: TrackedFeed | URL | null) {
    setFailed(false);
    setLoading(true);
    try {
      const source = item && !(item instanceof URL)
        ? await feedTemplate(browserClient(), item)
        : customTemplate(item?.href ?? "");
      restore(source);
      setSearch("");
      navigate("Configure");
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }
  function navigate(next: Step) {
    setStep(next);
    requestAnimationFrame(() => {
      const builder = document.getElementById("builder");
      builder?.focus({ preventScroll: true });
      if (window.scrollY > 0) window.scrollTo({ top: 0, behavior: "instant" });
    });
  }
  async function run(action: Action) {
    setResult({ kind: "pending" });
    try {
      const observedAfterMs = action === "live" ? timestamp(time ? Number(time) : Date.now() - Number(age) * 1000) : cutoff;
      const input = action === "example" ? exampleObservation.request
        : hash ? { policyHash: hash, observedAfterMs } : policy ? { policy, observedAfterMs } : null;
      if (!input) throw new Error("This draft only supports a local preview.");
      const rows = await requestReceipts({ action, input, payment, verifierUrl });
      setResult({ kind: "checked", live: action === "live", rows });
    } catch (error) {
      setResult({ kind: "error", message: error instanceof Error ? error.message : "The request failed." });
    }
  }

  const ages = <Field>
    <span class="text-sm font-medium" id="age-label">Maximum age</span>
    <RadioGroup aria-labelledby="age-label" class="flex flex-wrap gap-4" value={age}
      onValueChange={value => { reset(); setAge(value); setTime(""); }}>
      {["30", "60", "300"].map(value => <label key={value} class="flex items-center gap-2">
        <RadioGroupItem value={value} disabled={busy} />{value}s
      </label>)}
    </RadioGroup>
    <p class="muted">Reject observations older than this window.</p>
  </Field>;

  return <section id="builder" tabIndex={-1} class="space-y-8 py-8 outline-none sm:space-y-10">
    <Stepper aria-label="Build and verify an observation" steps={steps} current={steps.indexOf(step)}
      class="border-b pb-7" disabled={busy} onStepChange={index => navigate(steps[index] ?? "Choose")} />
    {step === "Choose" ? <div class="mx-auto max-w-2xl space-y-7 py-4 text-center md:py-12">
      <div class="space-y-3">
        <h1>What data do you need?</h1>
        <p class="text-muted-foreground">Choose a feed to customize or paste a public HTTPS URL.</p>
      </div>
      <FieldSet disabled={loading} class="min-w-0">
        <FeedPicker feeds={feeds} query={search} onQueryChange={setSearch} onChoose={choose} />
      </FieldSet>
      {loading && <p role="status" class="flex justify-center gap-2"><Spinner />Loading feed…</p>}
      {failed && <Alert role="alert">Could not load this feed. Try again or use a custom API.</Alert>}
      <div class="flex items-center gap-4 text-xs text-muted-foreground">
        <hr class="flex-1" />or<hr class="flex-1" />
      </div>
      <Button type="button" variant="outline" disabled={loading} onClick={() => choose(null)}><Plus />Use Custom</Button>
    </div> : step === "Configure" ? <div class="grid items-start gap-8 lg:grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)] lg:gap-12">
      <Editor template={template} draft={draft} unit={unit} raw={raw} error={draft.transport.url || raw !== undefined ? error : undefined}
        onBack={() => navigate("Choose")} onReset={() => restore(template)} onChange={change}
        onJson={(text, parsed) => {
          if (parsed) {
            const next = previewTarget(template, parsed);
            change(parsed, next?.path === target?.path ? unit : next?.unit ?? "");
          }
          setRaw(text);
          setInvalidJson(!parsed);
        }} />
      <aside class="min-w-0 space-y-4 lg:sticky lg:top-[var(--pin)]">
        <Panel title="Output preview">
          <div aria-live="polite" class="min-w-0 space-y-3">
            {error ? <p class="muted">Complete the request and policy to preview the output.</p> : <>
              <Badge variant="outline">{selectedFeed ? "Public preview · Unverified" : "Local sample · Unverified"}</Badge>
              {selectedFeed && !latest ? <p>Latest value unavailable.</p> : target ?
                <p class="wrap-anywhere font-mono text-2xl font-semibold">{target.value} <span class="text-sm font-normal">{unit}</span></p>
                : <p class="muted">Custom expressions show the output schema only.</p>}
              <dl class="space-y-2 break-all font-mono text-xs">
                {draft.program.outputs.map(output => <div key={output.name} class="flex justify-between gap-3">
                  <dt>{output.name}</dt><dd>{typeof output.solType === "string" ? output.solType : JSON.stringify(output.solType)}</dd>
                </div>)}
              </dl>
              {latest && <p class="muted">Observed {new Date(latest.observedAtMs).toISOString()}</p>}
            </>}
          </div>
          <div class="border-t pt-4">{ages}</div>
          <Button id="builder-next" type="button" class="w-full" disabled={!!error} onClick={() => navigate("Access")}>Continue to access</Button>
          <p class="muted">Preview uses sample data. It sends no request to the URL.</p>
        </Panel>
      </aside>
    </div> : <div class="grid items-start gap-6 lg:grid-cols-12">
      <div class="min-w-0 space-y-4 lg:col-span-8">
        <Button type="button" variant="link" class="px-0" disabled={busy} onClick={() => navigate(step === "Access" ? "Configure" : "Access")}><ArrowLeft />Back</Button>
        <h1>{step === "Access" ? "How will your app authorize requests?" : "Add it to your app"}</h1>
        {step === "Access" && <>
          <p>Select an access method. Review the sample cost before payment. No purchase happens here.</p>
          <RadioGroup aria-label="Access method" value={payment} onValueChange={value => { reset(); setPayment(value); }}>
            {methods.map(([method, description]) => <label key={method} class="flex cursor-pointer items-center gap-3 rounded-xs border p-4 has-checked:border-foreground">
              <RadioGroupItem disabled={busy} value={method} id={"method-" + method.replaceAll(" ", "-")} />
              <span class="flex-1"><strong>{method}</strong><span class="block text-sm text-muted-foreground">{description}</span></span>
              <Badge variant="outline">{payment === method ? "Selected" : "Select"}</Badge>
            </label>)}
          </RadioGroup>
          <Panel title="Sample cost before payment">
            {payment === "Public preview" ? <p>Free sample preview. Public reads have no receipt.</p> : !supported ?
              <p>Mock payments require a catalog feed or the example price policy.</p> : <>
              <p>$0.002 per live result · $0.005 per history page (up to 5 rows). No money changes hands.</p>
              <Accordion><AccordionItem value="request">
                <AccordionTrigger>Advanced request</AccordionTrigger>
                <AccordionContent class="space-y-3">
                  <code class="block text-xs">{schemaText(draft.program.outputs)}</code>
                  <Field>
                    <FieldLabel for="cutoff">Override observedAfterMs · Unix ms</FieldLabel>
                    <Input id="cutoff" type="number" min="1" placeholder={String(cutoff)} value={time} disabled={busy}
                      onInput={event => { reset(); setTime(event.currentTarget.value); }} />
                  </Field>
                  <p class="muted">Leave this blank to use the maximum age. History has no live cutoff.</p>
                </AccordionContent>
              </AccordionItem></Accordion>
              {custom && <p class="muted">Request a live result before history.</p>}
              <div class="actions">
                <Button type="button" disabled={busy} onClick={() => run("live")}>Request live observation</Button>
                <Button type="button" variant="outline" disabled={busy} onClick={() => run("history")}>Get paid history</Button>
              </div>
            </>}
          </Panel>
        </>}
        {step === "Integrate" && <>
          <Integration source={hash ? { kind: "tracked", hash } : policy ? { kind: "mock", policy } : { kind: "sample", policy: draft }} age={age} payment={payment} />
        </>}
      </div>
      <aside id="receipt" class="min-w-0 space-y-4 break-words lg:col-span-4">
        <p class="eyebrow">Feed receipt</p>
        <Panel title={name + " (Sample)"}>
          <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-3 text-sm [&_dd]:break-all [&_dd]:text-right">
            <dt>Source</dt><dd>{selectedFeed?.source ?? endpoint?.hostname ?? "—"}</dd>
            <dt>Field</dt><dd>{target?.path ?? "Custom"}</dd>
            <dt>Unit</dt><dd>{unit || "—"}</dd>
            <dt>Maximum age</dt><dd>{time ? "Custom cutoff" : age + "s"}</dd>
            <dt>Access</dt><dd>{payment}</dd>
          </dl>
          <Badge variant="secondary">V1 preview · Sample data</Badge>
          {step === "Integrate" ? <Button asChild class="w-full"><a id="builder-next" href="/docs">Read the quickstart</a></Button> :
            <Button type="button" id="builder-next" class="w-full" disabled={busy}
              onClick={() => navigate("Integrate")}>Continue to integration</Button>}
          <div aria-live="polite" class="space-y-3">{result.kind !== "idle" && <Results result={result} feed={selectedFeed} />}</div>
          <Accordion><AccordionItem value="verifier">
            <AccordionTrigger>Browser verifier</AccordionTrigger>
            <AccordionContent class="space-y-3">
              <p class="muted">The example registration omits its proof. Test it to see the rejection.</p>
              <Button type="button" variant="secondary" class="h-auto whitespace-normal" disabled={busy} onClick={() => run("example")}>Test incomplete registration</Button>
            </AccordionContent>
          </AccordionItem></Accordion>
        </Panel>
      </aside>
    </div>}
  </section>;
}
