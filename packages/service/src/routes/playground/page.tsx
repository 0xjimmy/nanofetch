import { batch, useSignal } from "@preact/signals";
import { useEffect, useMemo } from "preact/hooks";
import { canonicalJson, type Policy, type TrackedFeed } from "@nanofetch/sdk";
import { ArrowLeft, Plus, RotateCcw } from "@/lib/icons";
import { FeedPicker } from "@/components/feed-picker";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldLabel, FieldSet } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Access, type Selection } from "./access";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Stepper } from "@/components/ui/stepper";
import { browserClient } from "@/layout";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Editor } from "./editor";
import {
  approvedRequest, customTemplate, evaluateDraft, feedTemplate, maximumAge, parseDraft, parseResponse,
  validateDraft, type Template,
} from "./draft";
import { Integration } from "./integrate";
import { previewRequest, usePreview } from "./preview";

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
  const view = useSignal("form");
  const editorKey = useSignal(0);
  const raw = useSignal<string | undefined>(undefined);
  const invalidJson = useSignal("");
  const age = useSignal("60");
  const unit = useSignal("s");
  const selection = useSignal<Selection>({ payment: "API key" });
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
  const error = invalidJson.value || validateDraft(current);
  const title = approvedRequest(current.transport)?.label ?? "Custom API";
  const sample = preview.state;
  const evaluation = useMemo(() => {
    if (error || response.error || !sample.text.trim()) return;
    // The catalog's timestamped fixtures use a fixed clock.
    const at = sample.kind === "Fetched" ? sample.fetchedAtMs : sample.kind === "Example" ? 1_800_000_000_400 : Date.now();
    return { ...evaluateDraft(current, sample.text, at), at };
  }, [current, sample, error, response.error]);
  const blocked = !!error || !ageMs || !!response.error || loading.value || evaluation?.kind === "error";

  function change(next: Policy, text?: string) {
    batch(() => {
      if (canonicalJson(previewRequest(next.transport)) !== canonicalJson(previewRequest(draft.value.transport)) ||
          (invalidJson.value && preview.state.kind === "Loading")) {
        preview.change(next.transport);
      }
      draft.value = next;
      raw.value = text;
      invalidJson.value = "";
    });
  }

  function editJson(text: string) {
    try { change(parseDraft(text), text); }
    catch (error) {
      preview.cancel();
      batch(() => { raw.value = text; invalidJson.value = error instanceof Error ? error.message : "Enter valid policy JSON."; });
    }
  }

  function restore(source: Template) {
    batch(() => {
      step.value = "Configure";
      template.value = source;
      view.value = "form";
      editorKey.value++;
      preview.change(source.policy.transport);
      draft.value = source.policy;
      raw.value = undefined;
      invalidJson.value = "";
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

  return <section id="builder" tabIndex={-1} class={step.value === "Configure" ? "space-y-4 py-4 outline-none" : "space-y-6 py-8 outline-none"}>
    <Stepper aria-label="Build an observation request" steps={steps} current={steps.indexOf(step.value)}
      class={step.value === "Configure" ? "border-b pb-4" : "border-b pb-6"} onStepChange={index => navigate(steps[index] ?? "Configure")} />
    {step.value === "Choose" ? <div class="mx-auto max-w-2xl space-y-6 py-8">
      <h1>Choose a feed</h1>
      <p class="muted">Search by provider, market, symbol or field. You can edit the request and its outputs in the next step.</p>
      <FieldSet disabled={loading.value} class="grid min-w-0 items-start gap-4">
        <FeedPicker feeds={feeds} query={search} onChoose={choose} />
        <Button variant="outline" onClick={() => restore(customTemplate(""))}><Plus />Custom API</Button>
        {loading.value && <p role="status">Loading policy…</p>}
        <FieldError>{failed.value && "Could not load this policy. Try another feed."}</FieldError>
      </FieldSet>
    </div> : step.value === "Configure" ? <Tabs value={view} class="min-w-0 gap-4">
      <div class="flex flex-wrap items-center gap-2">
        <h1 class="mr-auto wrap-anywhere text-xl max-sm:basis-full">{title}</h1>
        <TabsList aria-label="Policy editor">
          <TabsTrigger value="form">Form</TabsTrigger>
          <TabsTrigger value="json">Policy JSON</TabsTrigger>
        </TabsList>
        <Button variant="ghost" size="sm" disabled={loading.value} onClick={() => restore(template.value)}><RotateCcw />Reset</Button>
      </div>
      <Editor key={editorKey.value} draft={current} raw={raw.value} invalidJson={!!invalidJson.value} fields={response.fields}
        responseError={response.error} preview={preview} evaluation={evaluation} onChange={next => change(next)} onJson={editJson}
        error={current.transport.url || raw.value !== undefined ? error : undefined} />
      <div class="flex flex-wrap items-start justify-between gap-3 border-t pt-4">
        <Field class="w-auto">
          <div class="flex items-center gap-2">
            <FieldLabel for="age">Maximum age</FieldLabel>
            <Input id="age" class="w-20" type="number" min="0" step="any" required value={age.value} aria-invalid={!ageMs}
              onInput={event => { age.value = event.currentTarget.value; }} />
            <Select value={unit}>
              <SelectTrigger aria-label="Age unit" class="w-32"><SelectValue placeholder={unit.value} /></SelectTrigger>
              <SelectContent>
                <SelectItem value="ms">Milliseconds</SelectItem>
                <SelectItem value="s">Seconds</SelectItem>
                <SelectItem value="min">Minutes</SelectItem>
                <SelectItem value="h">Hours</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <FieldDescription>The cutoff applies to the observation. Use policy guards to limit the age of source data.</FieldDescription>
          <FieldError>{!ageMs && "Enter a positive age in whole milliseconds with a valid cutoff."}</FieldError>
        </Field>
        <Button id="builder-next" class="max-sm:w-full" disabled={blocked} onClick={() => navigate("Access")}>Continue to access</Button>
      </div>
    </Tabs> : <div class="mx-auto min-w-0 max-w-3xl space-y-6">
      <Button variant="link" class="px-0" onClick={() => navigate(step.value === "Access" ? "Configure" : "Access")}><ArrowLeft />Back</Button>
      <h1>{step.value === "Access" ? "Access method" : "Integrate"}</h1>
      <p class="muted">{title} · Maximum age {age.value} {unit.value}</p>
      {ageMs && (step.value === "Access" ? <Access previous={selection.value}
        next={choice => { selection.value = choice; navigate("Integrate"); }} />
        : <Integration policy={current} ageMs={ageMs} {...selection.value}
          tracked={template.value.kind === "feed" && canonicalJson(template.value.policy) === canonicalJson(current)} />)}
    </div>}
  </section>;
}
