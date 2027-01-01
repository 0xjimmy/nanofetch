import { batch, useComputed, useSignal } from "@preact/signals";
import { useEffect } from "preact/hooks";
import { canonicalJson, type Policy, type TrackedFeed } from "@nanofetch/sdk";
import { ArrowLeft, Plus, RotateCcw } from "@/lib/icons";
import { FeedPicker } from "@/components/feed-picker";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { FieldError, FieldSet } from "@/components/ui/field";
import { Stepper } from "@/components/ui/stepper";
import { browserClient } from "@/layout";
import { feedTitle, feedType, sourceName } from "../../feed-meta";
import { Access, type Selection } from "./access";
import { Editor } from "./editor";
import {
  approvedRequest, customTemplate, evaluateDraft, feedTemplate, maximumAge, parseDraft, parseExactJson, responseFields,
  validateDraft, type Template,
} from "./draft";
import { Integration } from "./integrate";
import type { MarketPreset } from "./presets";
import { previewRequest, usePreview } from "./preview";

const steps = ["Choose", "Configure", "Access", "Integrate"] as const;
type Step = typeof steps[number];
type Props = { feeds: TrackedFeed[]; initial: Template | null; verifierUrl: string };

export default function Playground({ feeds, initial, verifierUrl }: Props) {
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
  const preview = usePreview(draft.peek().transport);
  const response = useComputed(() => {
    const text = preview.signal.value.text;
    if (!text.trim()) return { data: undefined, fields: [], error: undefined };
    try {
      const data = parseExactJson(text);
      return { data, fields: responseFields(data), error: undefined };
    } catch { return { data: undefined, fields: [], error: "Enter valid response JSON with unique keys." }; }
  });
  const ageMs = useComputed(() => maximumAge(age.value, unit.value));
  const error = useComputed(() => invalidJson.value || validateDraft(draft.value));
  const evaluation = useComputed(() => {
    const policy = draft.value;
    const sample = preview.signal.value;
    if (invalidJson.value || !policy.program.outputs.length || response.value.error || !sample.text.trim()) return;
    // The catalog's timestamped fixtures use a fixed clock.
    const at = sample.kind === "Fetched" ? sample.fetchedAtMs : sample.kind === "Example" ? 1_800_000_000_400
      : sample.kind === "Pasted" ? sample.pastedAtMs : undefined;
    if (!at) return;
    return { ...evaluateDraft(policy, sample.text, at), at };
  });
  const current = draft.value;
  const source = template.value;
  const rawLabel = source.kind === "feed" ? source.feed.label : source.kind === "preset" ? source.label
    : approvedRequest(current.transport)?.label ?? "Custom API";
  const title = source.kind === "feed" ? feedTitle(rawLabel) : rawLabel;
  const kindTag = source.kind === "feed" ? feedType(rawLabel) : undefined;
  const provider = source.kind === "feed" ? sourceName(source.feed) : source.kind === "preset" ? source.provider : undefined;
  const issue = error.value || (!ageMs.value && "Enter a valid maximum age.") || response.value.error ||
    (evaluation.value?.kind === "error" && evaluation.value.message);
  const blocked = !!issue || loading.value;
  const { outputs } = current.program;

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
      preview.reset(source.policy.transport, source.kind !== "feed");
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
    if (location.hash !== "#request") {
      if (initial && initial.kind !== "feed" && initial.policy.transport.url) preview.reset(initial.policy.transport, true);
      return;
    }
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

  function choosePreset(preset: MarketPreset) {
    restore({ kind: "preset", label: preset.label, provider: preset.provider, policy: preset.policy });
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
      <FieldSet disabled={loading.value} class="grid min-w-0 items-start gap-6">
        <FeedPicker feeds={feeds} query={search} onChoose={choose} onChoosePreset={choosePreset} />
        <div class="my-2 flex items-center gap-4 text-sm text-muted-foreground">
          <hr class="flex-1" />or<hr class="flex-1" />
        </div>
        <Button variant="outline" onClick={() => restore(customTemplate(""))}><Plus />Custom API</Button>
        {loading.value && <p role="status">Loading policy…</p>}
        <FieldError>{failed.value && "Could not load this policy. Try another feed."}</FieldError>
      </FieldSet>
    </div> : step.value === "Configure" ? <div class="min-w-0 space-y-5">
      <div class="flex flex-wrap items-center gap-2">
        <div class="mr-auto flex min-w-0 flex-wrap items-center gap-2 max-sm:basis-full">
          <h1 class="wrap-anywhere text-xl">{title}</h1>
          {source.kind === "preset" && <Badge variant="outline">Custom preset</Badge>}
          {kindTag && <Badge variant="secondary">{kindTag}</Badge>}
          {provider && <Badge variant="secondary">{provider}</Badge>}
        </div>
        <Button variant={view.value === "json" ? "default" : "outline"} size="sm"
          disabled={view.value === "json" && !!invalidJson.value}
          onClick={() => { view.value = view.value === "json" ? "form" : "json"; }}>
          {view.value === "json" ? "Visual editor" : "Policy JSON"}
        </Button>
        <Button variant="ghost" size="sm" disabled={loading.value} onClick={() => restore(template.value)}><RotateCcw />Reset</Button>
      </div>
      <Editor key={editorKey.value} draft={current} raw={raw.value} invalidJson={!!invalidJson.value} fields={response.value.fields}
        responseData={response.value.data} responseError={response.value.error} preview={preview} evaluation={evaluation.value} onChange={next => change(next)} onJson={editJson}
        error={error.value} age={age} unit={unit} ageMs={ageMs.value} custom={source.kind === "custom"} view={view} />
      <div class="flex flex-wrap items-center justify-between gap-3 border-t pt-4">
        <p role="status" class="min-w-0 text-sm wrap-anywhere text-muted-foreground">
          {issue || <>Ready · {outputs.length} {outputs.length === 1 ? "output" : "outputs"} · Max age {age.value} {unit.value}</>}
        </p>
        <Button id="builder-next" class="max-sm:w-full" disabled={blocked} onClick={() => navigate("Access")}>Continue to access</Button>
      </div>
    </div> : <div class="mx-auto min-w-0 max-w-3xl space-y-6">
      <Button variant="link" class="px-0" onClick={() => navigate(step.value === "Access" ? "Configure" : "Access")}><ArrowLeft />Back</Button>
      <h1>{step.value === "Access" ? "Access method" : "Integrate"}</h1>
      <p class="muted">{title} · Maximum age {age.value} {unit.value}</p>
      {ageMs.value && (step.value === "Access" ? <Access previous={selection.value}
        next={choice => { selection.value = choice; navigate("Integrate"); }} />
        : <Integration verifierUrl={verifierUrl} policy={current} ageMs={ageMs.value} {...selection.value}
          tracked={template.value.kind === "feed" && canonicalJson(template.value.policy) === canonicalJson(current)} />)}
    </div>}
  </section>;
}
