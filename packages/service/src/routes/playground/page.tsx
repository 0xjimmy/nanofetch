import { batch, useSignal } from "@preact/signals";
import { useEffect, useMemo } from "preact/hooks";
import { canonicalJson, type Policy, type TrackedFeed } from "@nanofetch/sdk";
import { ArrowLeft, Plus, RotateCcw } from "@/lib/icons";
import { FeedPicker } from "@/components/feed-picker";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldLabel, FieldSet } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Stepper } from "@/components/ui/stepper";
import { browserClient, Panel } from "@/layout";
import { Editor } from "./editor";
import {
  approvedRequest, customTemplate, feedTemplate, maximumAge, parseDraft, previewOutput, parseResponse, sourceField,
  validateDraft, type Template,
} from "./draft";
import { Integration, methods } from "./integrate";
import { usePreview } from "./preview";

const steps = ["Choose", "Configure", "Access", "Integrate"] as const;
type Step = typeof steps[number];
type Props = { feeds: TrackedFeed[]; initial: Template | null };

export default function Playground({ feeds, initial }: Props) {
  const step = useSignal<Step>(initial ? "Configure" : "Choose");
  const search = useSignal("");
  const loading = useSignal(false);
  const failed = useSignal(false);
  const template = useSignal(initial ?? customTemplate(""));
  const draft = useSignal(template.value.policy);
  const raw = useSignal<string | undefined>(undefined);
  const invalidJson = useSignal(false);
  const age = useSignal("60");
  const unit = useSignal("s");
  const payment = useSignal("API key");
  const current = draft.value;
  const preview = usePreview(current.transport);
  const responseText = preview.state.text;
  const response = useMemo(() => {
    if (!responseText.trim()) return { fields: [] };
    try {
      return { fields: parseResponse(responseText) };
    } catch { return { fields: [], error: "Enter valid response JSON with unique keys." }; }
  }, [responseText]);
  const ageMs = maximumAge(age.value, unit.value);
  const error = invalidJson.value ? "Enter valid V1 policy JSON." : validateDraft(current);
  const approved = approvedRequest(current.transport);
  const title = approved?.label ?? "Custom API";
  const blocked = !!error || !ageMs || !!response.error || loading.value;

  function change(next: Policy, text?: string) {
    batch(() => {
      if (canonicalJson(next.transport) !== canonicalJson(draft.value.transport) || (invalidJson.value && preview.state.kind === "Loading")) {
        preview.change(next.transport);
      }
      draft.value = next;
      raw.value = text;
      invalidJson.value = false;
    });
  }

  function editJson(text: string) {
    try { change(parseDraft(text), text); }
    catch {
      preview.cancel();
      batch(() => { raw.value = text; invalidJson.value = true; });
    }
  }

  function restore(source: Template) {
    batch(() => {
      step.value = "Configure";
      template.value = source;
      preview.change(source.policy.transport, true);
      draft.value = source.policy;
      raw.value = undefined;
      invalidJson.value = false;
      age.value = "60";
      unit.value = "s";
      search.value = "";
      failed.value = false;
    });
  }

  useEffect(() => {
    if (location.hash !== "#request") return;
    try {
      const url = sessionStorage.getItem("nf:request");
      sessionStorage.removeItem("nf:request");
      if (url) restore(customTemplate(url));
    } catch {
      // Storage can be unavailable in a private browsing session. Keep the empty editor.
    } finally {
      history.replaceState(history.state, "", location.pathname + location.search);
    }
  }, []);

  async function choose(item: TrackedFeed | URL) {
    if (loading.value) return;
    if (item instanceof URL) return restore(customTemplate(item.href));
    loading.value = true;
    try { restore(await feedTemplate(browserClient(), item)); }
    catch { failed.value = true; }
    finally { loading.value = false; }
  }

  function navigate(next: Step) {
    step.value = next;
    requestAnimationFrame(() => {
      document.getElementById("builder")?.focus({ preventScroll: true });
      window.scrollTo({ top: 0, behavior: "instant" });
    });
  }

  return <section id="builder" tabIndex={-1} class="space-y-6 py-8 outline-none">
    <Stepper aria-label="Build an observation request" steps={steps} current={steps.indexOf(step.value)}
      class="border-b pb-6" onStepChange={index => navigate(steps[index] ?? "Configure")} />
    {step.value === "Choose" ? <div class="mx-auto max-w-2xl space-y-6 py-8">
      <h1>Choose a feed</h1>
      <p class="muted">Search by provider, market, symbol or field. You can edit the request and its outputs in the next step.</p>
      <FieldSet disabled={loading.value} class="grid min-w-0 items-start gap-4">
        <FeedPicker feeds={feeds} query={search} onChoose={choose} />
        <Button variant="outline" onClick={() => restore(customTemplate(""))}><Plus />Custom API</Button>
        {loading.value && <p role="status">Loading policy…</p>}
        <FieldError>{failed.value && "Could not load this policy. Try another feed."}</FieldError>
      </FieldSet>
    </div> : step.value === "Configure" ? <>
      <div class="flex items-center justify-between gap-2">
        <h1 class="wrap-anywhere text-2xl">{title}</h1>
        <Button variant="ghost" size="sm" disabled={loading.value} onClick={() => restore(template.value)}><RotateCcw />Reset</Button>
      </div>
      <div class="grid items-start gap-6 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
        <Editor draft={current} raw={raw.value} invalidJson={invalidJson.value} fields={response.fields}
          responseError={response.error} preview={preview} onChange={next => change(next)} onJson={editJson}
          error={current.transport.url || raw.value !== undefined ? error : undefined} />
        <aside class="min-w-0 lg:sticky lg:top-[var(--pin)]">
          <Panel title="Output preview">
            <div aria-live="polite" class="min-w-0 space-y-3">
              {error ? <p class="muted">Complete the request and policy to see the output.</p> : <>
                {current.program.outputs.map(output => {
                  const value = previewOutput(output, response.fields);
                  const original = approved?.policy.program.outputs.find(item => item.expr === output.expr);
                  const field = sourceField(output, response.fields);
                  return <div key={output.name} class="space-y-1 wrap-anywhere">
                    <div class="flex justify-between gap-2 font-mono text-xs">
                      <strong>{output.name}</strong><span>{typeof output.solType === "string" ? output.solType : JSON.stringify(output.solType)}</span>
                    </div>
                    {value === undefined ? <p class="muted">No local value for this expression.</p>
                      : <p class="font-mono text-2xl font-semibold">{value}</p>}
                    {original && field && value !== undefined && <p class="muted">Source value {String(field.value)} {approved?.unit}</p>}
                  </div>;
                })}
                {responseText && !response.error && <p class="muted">{preview.state.kind} response. This preview does not check guards or signatures.</p>}
              </>}
            </div>
            <Field class="border-t pt-4">
              <FieldLabel for="age">Maximum age</FieldLabel>
              <div class="grid grid-cols-2 gap-2">
                <Input id="age" type="number" min="0" step="any" required value={age.value} aria-invalid={!ageMs}
                  onInput={event => { age.value = event.currentTarget.value; }} />
                <Select value={unit}>
                  <SelectTrigger aria-label="Age unit"><SelectValue placeholder={unit.value} /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="ms">Milliseconds</SelectItem>
                    <SelectItem value="s">Seconds</SelectItem>
                    <SelectItem value="min">Minutes</SelectItem>
                    <SelectItem value="h">Hours</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <FieldDescription>Reject observations at or before this cutoff. Payload timestamps can differ.</FieldDescription>
              <FieldError>{!ageMs && "Enter an age that gives a positive whole number of milliseconds and a valid cutoff."}</FieldError>
            </Field>
            <Button id="builder-next" class="w-full" disabled={blocked} onClick={() => navigate("Access")}>Continue to access</Button>
          </Panel>
        </aside>
      </div>
    </> : <div class="mx-auto min-w-0 max-w-3xl space-y-6">
      <Button variant="link" class="px-0" onClick={() => navigate(step.value === "Access" ? "Configure" : "Access")}><ArrowLeft />Back</Button>
      <h1>{step.value === "Access" ? "Access method" : "Integrate"}</h1>
      <p class="muted">{title} · Maximum age {age.value} {unit.value}</p>
      {step.value === "Access" ? <>
        <RadioGroup aria-label="Access method" value={payment}>
          {methods.map(([method, description]) => <label key={method} class="flex cursor-pointer items-center gap-3 rounded-xs border p-4 has-checked:border-foreground">
            <RadioGroupItem value={method} id={"method-" + method.replaceAll(" ", "-")} />
            <span><strong>{method}</strong><span class="block text-sm text-muted-foreground">{description}</span></span>
          </label>)}
        </RadioGroup>
        <Button id="builder-next" onClick={() => navigate("Integrate")}>Continue</Button>
      </> : ageMs && <Integration policy={current} ageMs={ageMs} payment={payment.value}
        tracked={template.value.kind === "feed" && canonicalJson(template.value.policy) === canonicalJson(current)} />}
    </div>}
  </section>;
}
