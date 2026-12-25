import { batch, useSignal } from "@preact/signals";
import { ArrowLeft, Plus } from "@/lib/icons";
import { FeedPicker } from "@/components/feed-picker";
import { Editor } from "./editor";
import { customTemplate, feedTemplate, mockPolicy, previewTarget, trackedFeed, validateDraft, type Template } from "./draft";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel, FieldSet, FieldTitle } from "@/components/ui/field";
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
  ["Public preview", "No key required for catalog reads."],
  ["API key", "Server only. Keep real keys out of client code."],
  ["x402", "Pay per request via HTTP payment header."],
  ["MPP", "Metered quote approved before payment."],
] as const;

export default function Playground({ feeds, initial, cutoff, verifierUrl }: Props) {
  const start = initial ?? customTemplate("");
  const step = useSignal<Step>(initial ? "Configure" : "Choose");
  const search = useSignal("");
  const loading = useSignal(false);
  const failed = useSignal(false);
  const template = useSignal<Template>(start);
  const draft = useSignal<Policy>(start.policy);
  const unit = useSignal(previewTarget(start, start.policy)?.unit ?? "");
  const raw = useSignal<string | undefined>(undefined);
  const invalidJson = useSignal(false);
  const age = useSignal("60");
  const time = useSignal("");
  const payment = useSignal("Public preview");
  const result = useSignal<Result>({ kind: "idle" });

  const busy = result.value.kind === "pending";
  const currentTemplate = template.value;
  const currentDraft = draft.value;
  const currentUnit = unit.value;
  const currentPayment = payment.value;
  const selectedFeed = trackedFeed(currentTemplate, currentDraft);
  const hash = selectedFeed?.policyHash;
  const custom = !selectedFeed;
  const policy = custom ? mockPolicy(currentDraft) : null;
  const supported = !custom || !!policy;
  const target = previewTarget(currentTemplate, currentDraft);
  const endpoint = URL.parse(currentDraft.transport.url);
  const name = selectedFeed?.label ?? endpoint?.hostname ?? "Custom API";
  const error = invalidJson.value ? "Enter valid V1 policy JSON." : validateDraft(currentDraft);
  const latest = selectedFeed && currentTemplate.kind === "feed" ? currentTemplate.latest : null;

  function reset() { result.value = { kind: "idle" }; }
  function change(next: Policy, nextUnit = unit.value) {
    batch(() => {
      result.value = { kind: "idle" };
      draft.value = next;
      unit.value = nextUnit;
      raw.value = undefined;
      invalidJson.value = false;
      time.value = "";
    });
  }
  function restore(source: Template) {
    batch(() => {
      template.value = source;
      change(source.policy, previewTarget(source, source.policy)?.unit ?? "");
      age.value = "60";
      payment.value = "Public preview";
    });
  }
  async function choose(item: TrackedFeed | URL | null) {
    batch(() => { failed.value = false; loading.value = true; });
    try {
      const source = item && !(item instanceof URL)
        ? await feedTemplate(browserClient(), item)
        : customTemplate(item?.href ?? "");
      batch(() => {
        restore(source);
        search.value = "";
        loading.value = false;
      });
      navigate("Configure");
    } catch {
      batch(() => { failed.value = true; loading.value = false; });
    }
  }
  function navigate(next: Step) {
    step.value = next;
    requestAnimationFrame(() => {
      const builder = document.getElementById("builder");
      builder?.focus({ preventScroll: true });
      if (window.scrollY > 0) window.scrollTo({ top: 0, behavior: "instant" });
    });
  }
  async function run(action: Action) {
    result.value = { kind: "pending" };
    try {
      const observedAfterMs = action === "live" ? timestamp(time.value ? Number(time.value) : Date.now() - Number(age.value) * 1000) : cutoff;
      const input = action === "example" ? exampleObservation.request
        : hash ? { policyHash: hash, observedAfterMs } : policy ? { policy, observedAfterMs } : null;
      if (!input) throw new Error("This draft only supports a local preview.");
      const rows = await requestReceipts({ action, input, payment: currentPayment, verifierUrl });
      result.value = { kind: "checked", live: action === "live", rows };
    } catch (err) {
      result.value = { kind: "error", message: err instanceof Error ? err.message : "The request failed." };
    }
  }

  const ages = <Field>
    <FieldTitle id="age-label">Maximum age</FieldTitle>
    <RadioGroup aria-labelledby="age-label" class="flex flex-wrap gap-4" value={age}
      onValueChange={() => batch(() => { reset(); time.value = ""; })}>
      {["30", "60", "300"].map(value => <label key={value} class="flex items-center gap-2">
        <RadioGroupItem value={value} disabled={busy} />{value}s
      </label>)}
    </RadioGroup>
    <FieldDescription>Reject older observations.</FieldDescription>
  </Field>;

  return <section id="builder" tabIndex={-1} class="space-y-8 py-8 outline-none sm:space-y-10">
    <Stepper aria-label="Build and verify an observation" steps={steps} current={steps.indexOf(step.value)}
      class="border-b pb-7" disabled={busy} onStepChange={index => navigate(steps[index] ?? "Choose")} />
    {step.value === "Choose" ? <div class="mx-auto max-w-2xl space-y-7 py-4 text-center md:py-12">
      <h1>Choose a feed</h1>
      <FieldSet disabled={loading.value} class="min-w-0">
        <FeedPicker feeds={feeds} query={search} onChoose={choose} />
      </FieldSet>
      {loading.value && <p role="status" class="flex justify-center gap-2"><Spinner />Loading feed…</p>}
      {failed.value && <Alert variant="destructive"><AlertDescription>Could not load this feed. Try again or use a custom API.</AlertDescription></Alert>}
      <div class="flex items-center gap-4 text-xs text-muted-foreground">
        <hr class="flex-1" />or<hr class="flex-1" />
      </div>
      <Button type="button" variant="outline" disabled={loading.value} onClick={() => choose(null)}><Plus />Custom API</Button>
    </div> : step.value === "Configure" ? <div class="grid items-start gap-8 lg:grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)] lg:gap-12">
      <Editor template={currentTemplate} draft={currentDraft} unit={currentUnit} raw={raw.value}
        error={currentDraft.transport.url || raw.value !== undefined ? error : undefined}
        onBack={() => navigate("Choose")} onReset={() => restore(currentTemplate)} onChange={change}
        onJson={(text, parsed) => batch(() => {
          if (parsed) {
            const next = previewTarget(currentTemplate, parsed);
            change(parsed, next?.path === target?.path ? currentUnit : next?.unit ?? "");
          }
          raw.value = text;
          invalidJson.value = !parsed;
        })} />
      <aside class="min-w-0 space-y-4 lg:sticky lg:top-[var(--pin)]">
        <Panel title="Output preview">
          <div aria-live="polite" class="min-w-0 space-y-3">
            {error ? <p class="muted">Complete the request and policy to preview the output.</p> : <>
              <Badge variant="outline">{selectedFeed ? "Public preview" : "Local sample"}</Badge>
              {selectedFeed && !latest ? <p>Latest value unavailable.</p> : target ?
                <p class="wrap-anywhere font-mono text-2xl font-semibold">{target.value} <span class="text-sm font-normal">{currentUnit}</span></p>
                : <p class="muted">Custom expressions show the output schema only.</p>}
              <dl class="space-y-2 break-all font-mono text-xs">
                {currentDraft.program.outputs.map(output => <div key={output.name} class="flex justify-between gap-3">
                  <dt>{output.name}</dt><dd>{typeof output.solType === "string" ? output.solType : JSON.stringify(output.solType)}</dd>
                </div>)}
              </dl>
              {latest && <p class="muted">Observed {new Date(latest.observedAtMs).toISOString()}</p>}
            </>}
          </div>
          <div class="border-t pt-4">{ages}</div>
          <Button id="builder-next" type="button" class="w-full" disabled={!!error} onClick={() => navigate("Access")}>Continue to access</Button>
          <p class="muted">Sample preview only — no request sent.</p>
        </Panel>
      </aside>
    </div> : <div class="grid items-start gap-6 lg:grid-cols-12">
      <div class="min-w-0 space-y-4 lg:col-span-8">
        <Button type="button" variant="link" class="px-0" disabled={busy} onClick={() => navigate(step.value === "Access" ? "Configure" : "Access")}><ArrowLeft />Back</Button>
        <h1>{step.value === "Access" ? "Access method" : "Integrate"}</h1>
        {step.value === "Access" && <>
          <p class="muted">Choose how your app authenticates. Preview mode makes no real charges.</p>
          <RadioGroup aria-label="Access method" value={payment} onValueChange={reset}>
            {methods.map(([method, description]) => <label key={method} class="flex cursor-pointer items-center gap-3 rounded-xs border p-4 has-checked:border-foreground">
              <RadioGroupItem disabled={busy} value={method} id={"method-" + method.replaceAll(" ", "-")} />
              <span class="flex-1"><strong>{method}</strong><span class="block text-sm text-muted-foreground">{description}</span></span>
            </label>)}
          </RadioGroup>
          <Panel title="Estimated cost">
            {currentPayment === "Public preview" ? <p>Free public reads. No signed receipt.</p> : !supported ?
              <p>Mock payments require a catalog feed or the example price policy.</p> : <>
              <p>$0.002 / live · $0.005 / history page (5 rows).</p>
              <Accordion><AccordionItem value="request">
                <AccordionTrigger>Advanced request</AccordionTrigger>
                <AccordionContent class="space-y-3">
                  <code class="block text-xs">{schemaText(currentDraft.program.outputs)}</code>
                  <Field>
                    <FieldLabel for="cutoff">Override observedAfterMs (Unix ms)</FieldLabel>
                    <Input id="cutoff" type="number" min="1" placeholder={String(cutoff)} value={time.value} disabled={busy}
                      onInput={event => batch(() => { reset(); time.value = event.currentTarget.value; })} />
                    <FieldDescription>Overrides maximum age for live requests.</FieldDescription>
                  </Field>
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
        {step.value === "Integrate" && <>
          <Integration source={hash ? { kind: "tracked", hash } : policy ? { kind: "mock", policy } : { kind: "sample", policy: currentDraft }} age={age.value} payment={currentPayment} />
        </>}
      </div>
      <aside id="receipt" class="min-w-0 space-y-4 break-words lg:col-span-4">
        <Panel title={name}>
          <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-3 text-sm [&_dd]:break-all [&_dd]:text-right">
            <dt class="text-muted-foreground">Source</dt><dd>{selectedFeed?.source ?? endpoint?.hostname ?? "—"}</dd>
            <dt class="text-muted-foreground">Field</dt><dd>{target?.path ?? "Custom"}</dd>
            <dt class="text-muted-foreground">Unit</dt><dd>{currentUnit || "—"}</dd>
            <dt class="text-muted-foreground">Max age</dt><dd>{time.value ? "Custom cutoff" : age.value + "s"}</dd>
            <dt class="text-muted-foreground">Access</dt><dd>{currentPayment}</dd>
          </dl>
          {step.value === "Integrate" ? <Button asChild class="w-full"><a id="builder-next" href="/docs">Read the quickstart</a></Button> :
            <Button type="button" id="builder-next" class="w-full" disabled={busy}
              onClick={() => navigate("Integrate")}>Continue to integration</Button>}
          <div aria-live="polite" class="space-y-3">{result.value.kind !== "idle" && <Results result={result.value} feed={selectedFeed} />}</div>
          <Accordion><AccordionItem value="verifier">
            <AccordionTrigger>Browser verifier</AccordionTrigger>
            <AccordionContent class="space-y-3">
              <p class="muted">Verify that an incomplete registration is rejected.</p>
              <Button type="button" variant="secondary" class="h-auto whitespace-normal" disabled={busy} onClick={() => run("example")}>Test incomplete registration</Button>
            </AccordionContent>
          </AccordionItem></Accordion>
        </Panel>
      </aside>
    </div>}
  </section>;
}
