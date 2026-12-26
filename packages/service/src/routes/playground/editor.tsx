import { useSignal } from "@preact/signals";
import { useRef } from "preact/hooks";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import type { Policy } from "@nanofetch/sdk";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldLabel, FieldSet } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { appendFields, changeSource, changeType, type evaluateDraft, formatValue, previewTransport, suggestions, sourcePath, type Output, type ResponseField } from "./draft";
import { usePolicyHash, type usePreview } from "./preview";

type Props = {
  draft: Policy;
  raw: string | undefined;
  error: string | undefined;
  invalidJson: boolean;
  fields: ResponseField[];
  responseError: string | undefined;
  preview: ReturnType<typeof usePreview>;
  evaluation: (ReturnType<typeof evaluateDraft> & { at: number }) | undefined;
  onChange: (draft: Policy) => void;
  onJson: (text: string) => void;
};

export function Editor({ draft, raw, error, invalidJson, fields, responseError, preview, evaluation, onChange, onJson }: Props) {
  const { transport, program } = draft;
  const hash = usePolicyHash(draft, !!error || !program.outputs.length);
  const ids = useRef({ next: 0, map: new WeakMap<Output, number>() });
  const rowId = (output: Output) => {
    let id = ids.current.map.get(output);
    if (id === undefined) ids.current.map.set(output, id = ++ids.current.next);
    return id;
  };
  const changeRequest = (next: Policy["transport"]) => onChange({ ...draft, transport: next });
  const changeOutputs = (outputs: Output[]) => onChange({ ...draft, program: { ...program, outputs } });
  return <>
    {invalidJson && <div class="flex flex-wrap items-center gap-2">
      <FieldError>{error} The form shows the previous draft.</FieldError>
      <Button size="sm" variant="outline" onClick={() => onChange(draft)}>Restore previous draft</Button>
    </div>}
    <TabsContent value="form">
      <FieldSet disabled={invalidJson} class="min-w-0">
        <div class="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-2 sm:grid-cols-[6rem_minmax(0,1fr)]">
          <Select value={transport.method} onValueChange={method => {
            const { body, ...rest } = transport;
            changeRequest(method === "POST"
              ? { ...rest, method: "POST", body: body ?? "{}" } : { ...rest, method: "GET" });
          }}>
            <SelectTrigger aria-label="Method"><SelectValue placeholder={transport.method} /></SelectTrigger>
            <SelectContent>
              <SelectItem value="GET">GET</SelectItem>
              <SelectItem value="POST">POST</SelectItem>
            </SelectContent>
          </Select>
          <Input aria-label="Public HTTPS URL" type="url" spellcheck={false} class="min-w-0 font-mono" required
            value={transport.url} placeholder="https://api.example.com/price"
            onInput={event => changeRequest({ ...transport, url: event.currentTarget.value })} />
        </div>
        <details class="-mt-2 text-sm" open={transport.method === "POST"}>
          <summary class="w-fit cursor-pointer">Request settings</summary>
          <div class="mt-2 grid gap-2 sm:grid-cols-2">
            {transport.method === "POST" && <Field>
              <FieldLabel for="body">Request body</FieldLabel>
              <Textarea id="body" rows={3} class="font-mono" value={transport.body}
                onInput={event => changeRequest({ ...transport, body: event.currentTarget.value })} />
            </Field>}
            <Field>
              <FieldLabel for="timeout">Timeout (ms)</FieldLabel>
              <Input id="timeout" type="number" min="1" max={draft.time.maxRequestDurationMs} value={transport.timeoutMs}
                onInput={event => changeRequest({ ...transport, timeoutMs: Number(event.currentTarget.value) })} />
              <FieldDescription>Edit public headers and size limits in Policy JSON.</FieldDescription>
            </Field>
          </div>
        </details>
      </FieldSet>
    </TabsContent>
    <TabsContent value="json">
      <Textarea aria-label="Policy JSON" id="policy" rows={10} class="font-mono leading-relaxed" spellcheck={false}
        value={raw ?? JSON.stringify(draft, null, 2)} aria-invalid={!!error} onInput={event => onJson(event.currentTarget.value)} />
    </TabsContent>
    {!invalidJson && <FieldError>{error}</FieldError>}
    <FieldSet disabled={invalidJson} class="min-w-0">
      <div class="grid items-start gap-4 md:grid-cols-[minmax(0,4fr)_minmax(0,5fr)]">
        <Response transport={invalidJson ? undefined : previewTransport(transport)} fields={fields} preview={preview} outputs={program.outputs} error={responseError}
          onAdd={selected => changeOutputs(appendFields(program.outputs, selected))} />
        <section class="min-w-0 divide-y border">
          <div class="flex items-center justify-between p-3">
            <h2 class="text-base">Outputs</h2>
            <Button variant="outline" size="sm" onClick={() => {
              let n = program.outputs.length + 1;
              while (program.outputs.some(output => output.name === "value" + n)) n++;
              changeOutputs([...program.outputs, { name: "value" + n, type: "string", expr: "" }]);
            }}>Add output</Button>
          </div>
          {program.outputs.map((output, index) => {
            const id = rowId(output);
            return <OutputRow key={id} output={output} index={index} fields={fields}
              value={evaluation?.kind === "success" ? formatValue(evaluation.values[output.name]) : undefined}
              diagnostic={evaluation?.kind === "error" && evaluation.index === index ? evaluation.message : undefined}
              update={next => {
                ids.current.map.set(next, id);
                changeOutputs(program.outputs.map((item, i) => i === index ? next : item));
              }}
              remove={() => changeOutputs(program.outputs.filter((_, i) => i !== index))} />;
          })}
          <div class="space-y-1 p-3">
            <FieldError>{evaluation?.kind === "error" && evaluation.index === undefined && evaluation.message}</FieldError>
            <FieldDescription>Unsigned preview. {evaluation && (program.requires.some(expr => /(?<![.\w])observedAtMs\b/.test(expr))
              ? "Source guards use " + new Date(evaluation.at).toISOString() + " as the observation time."
              : "No guard compares source time with observation time.")}</FieldDescription>
          </div>
        </section>
      </div>
    </FieldSet>
    <FieldError>{responseError}</FieldError>
    {hash !== undefined && <FieldDescription class="wrap-anywhere">
      Policy hash <code>{hash || "Unavailable"}</code>
    </FieldDescription>}
  </>;
}

const types = ["string", "bool", "uint32", "uint64", "uint128", "uint256", "int32", "int256", "bytes", "bytes32", "address"] as const satisfies readonly Output["type"][];

function OutputRow({ output, index, fields, value, diagnostic, update, remove }: {
  value: string | undefined; diagnostic: string | undefined;
  output: Output; index: number; fields: ResponseField[]; update: (output: Output) => void; remove: () => void;
}) {
  const source = sourcePath(output);
  const empty = !output.expr.trim();
  const type = typeof output.type === "string" ? output.type : JSON.stringify(output.type);
  const choices = suggestions(output, fields);
  const editing = useSignal(empty);
  return <div class="space-y-2 p-3">
    <div class="flex items-center justify-between gap-2 md:hidden">
      <span class="min-w-0 truncate font-mono text-sm" title={source}>{output.name || "Unnamed"} · {type}</span>
      <Button variant="outline" size="sm" aria-expanded={editing.value}
        onClick={() => { editing.value = !editing.value; }}>{editing.value ? "Collapse" : "Edit"}</Button>
    </div>
    <div class={editing.value ? "space-y-2" : "space-y-2 max-md:hidden"}>
      <div class="grid grid-cols-2 gap-2 lg:grid-cols-3">
        <Field class="min-w-0 max-lg:col-span-2">
          <FieldLabel id={"source-" + index}>Source</FieldLabel>
          <Select disabled={!fields.length || (!empty && !source)} value={source ?? ""}
            onValueChange={path => update(changeSource(output, path))}>
            <SelectTrigger aria-labelledby={"source-" + index}><SelectValue placeholder={source ?? (empty ? "Select field" : "Expression")} /></SelectTrigger>
            <SelectContent>{fields.map(item => <SelectItem key={item.path} value={item.path}>{item.path}</SelectItem>)}</SelectContent>
          </Select>
        </Field>
        <Field class="min-w-0">
          <FieldLabel for={"name-" + index}>Output name</FieldLabel>
          <Input id={"name-" + index} value={output.name} onInput={event => update({ ...output, name: event.currentTarget.value })} />
        </Field>
        <Field class="min-w-0">
          <FieldLabel id={"type-" + index}>Type</FieldLabel>
          <Select value={type} onValueChange={next => {
            const match = types.find(item => item === next);
            if (match) update(changeType(output, match));
          }}>
            <SelectTrigger aria-labelledby={"type-" + index}><SelectValue placeholder={type} /></SelectTrigger>
            <SelectContent>{types.map(item => <SelectItem key={item} value={item}>{item}</SelectItem>)}</SelectContent>
          </Select>
        </Field>
      </div>
      <Field>
        <FieldLabel for={"expr-" + index}>Conversion · Expression</FieldLabel>
        <Input id={"expr-" + index} class="font-mono text-xs" aria-invalid={!!diagnostic} spellcheck={false} value={output.expr}
          onInput={event => update({ ...output, expr: event.currentTarget.value })} />
        {choices.map(choice => <Button key={choice.expr} size="sm" variant="link" class="h-auto justify-start whitespace-normal px-0 text-left wrap-anywhere"
          onClick={() => update({ ...choice, name: output.name })}>Use {choice.expr} ({choice.type.toString()})</Button>)}
      </Field>
    </div>
    <FieldError>{diagnostic}</FieldError>
    <div class="flex items-center justify-between gap-2">
      <output class="min-w-0 text-sm wrap-anywhere">
        <span class="block text-xs text-muted-foreground">Output preview</span>
        <strong class="font-mono">{value ?? "Preview unavailable"}</strong>
      </output>
      <Button size="sm" variant="ghost" aria-label={"Remove output " + (output.name || index + 1)} onClick={remove}>Remove</Button>
    </div>
  </div>;
}

function Response({ transport, fields, preview, outputs, error, onAdd }: {
  transport: Policy["transport"] | undefined; fields: ResponseField[]; preview: Props["preview"]; outputs: Output[]; error: string | undefined;
  onAdd: (fields: ResponseField[]) => void;
}) {
  const response = preview.state;
  const view = useSignal(transport || (fields.length && !error) ? "fields" : "json");
  const query = useSignal("");
  const selected = useSignal<string[]>([]);
  const paths = new Set(outputs.map(sourcePath));
  const chosen = new Set(selected.value);
  const term = query.value.trim().toLowerCase();
  const filtered = term ? fields.filter(field => field.path.toLowerCase().includes(term)) : fields;
  function list(multiple: boolean) {
    return <div class="min-w-0 space-y-2">
      <Input type="search" aria-label="Search response fields" placeholder="Search fields" value={query.value}
        onInput={event => { query.value = event.currentTarget.value; }} />
      <div class="max-h-44 divide-y overflow-auto">
        {!filtered.length && <FieldDescription>{fields.length ? "No matching fields." : response.kind === "Loading" ? "Loading…" : "Paste JSON to select fields."}</FieldDescription>}
        {filtered.map(field => {
          const added = paths.has(field.path);
          const checked = chosen.has(field.path);
          const label = <span class="grid min-w-0 flex-1 grid-cols-2 gap-2 font-mono text-xs wrap-anywhere">
            <span>{field.path}</span><span class="text-muted-foreground">{JSON.stringify(field.value)}</span>
          </span>;
          return multiple ? <label key={field.path} class="flex min-h-11 cursor-pointer items-center gap-2 py-2">
            <input type="checkbox" data-slot="checkbox" disabled={added} checked={added || checked}
              onChange={() => { selected.value = checked ? selected.value.filter(path => path !== field.path) : [...selected.value, field.path]; }} />
            {label}
          </label> : <div key={field.path} class="flex min-h-11 items-center gap-2 py-1">
            {label}
            <Button size="sm" variant="ghost" disabled={added} aria-label={(added ? "Selected " : "Add ") + field.path}
              onClick={() => onAdd([field])}>{added ? "Selected" : "Add"}</Button>
          </div>;
        })}
      </div>
    </div>;
  }
  return <section class={"min-w-0 space-y-2 border p-3 " + (response.text && !error && view.value === "fields" ? "max-md:order-last" : "")}>
    <Tabs value={view} class="gap-3">
      <div class="flex items-center justify-between gap-2">
        <h2 class="text-base">Response</h2>
        <TabsList aria-label="Response view" variant="line">
          <TabsTrigger value="fields">Fields</TabsTrigger>
          <TabsTrigger value="json">JSON</TabsTrigger>
        </TabsList>
      </div>
      <TabsContent value="fields">
        <div class="max-md:hidden">{list(false)}</div>
        <div class="md:hidden">
          <Dialog>
            <DialogTrigger class="w-full" variant="outline" disabled={!fields.length}
              onClick={() => { selected.value = []; query.value = ""; }}>Select fields</DialogTrigger>
            <DialogContent class="min-w-0">
              <DialogTitle>Select fields</DialogTitle>
              <DialogDescription>Checked fields include existing outputs.</DialogDescription>
              {list(true)}
              <DialogClose disabled={!selected.value.length} onClick={() => {
                onAdd(fields.filter(field => chosen.has(field.path)));
              }}>Add selected ({selected.value.length})</DialogClose>
            </DialogContent>
          </Dialog>
        </div>
      </TabsContent>
      <TabsContent value="json" class="space-y-2">
        <Textarea aria-label="Response JSON" rows={6} class="font-mono text-xs" spellcheck={false}
          value={response.text} aria-invalid={!!error} placeholder="Paste sample JSON"
          onInput={event => preview.paste(event.currentTarget.value)} />
        {fields.length > 0 && <Button size="sm" variant="outline" onClick={() => { view.value = "fields"; }}>Show fields</Button>}
      </TabsContent>
    </Tabs>
    <div class="flex flex-wrap items-center justify-between gap-2">
      <FieldDescription role="status" class="text-xs">
        {response.kind === "Fetched" ? <>Fetched <time dateTime={new Date(response.fetchedAtMs).toISOString()}>{new Date(response.fetchedAtMs).toLocaleString()}</time> · Cached globally</>
          : response.kind === "Example" ? "Catalog example"
          : response.kind === "Loading" ? "Fetching sample…"
          : response.text ? "Pasted sample" : "Paste a JSON response from your API."}
      </FieldDescription>
      {transport && response.kind !== "Loading" &&
        <Button variant="outline" size="sm" onClick={() => preview.load(transport)}>
          {response.kind === "Failed" ? "Retry" : "Fetch response"}
        </Button>}
    </div>
    <FieldError>{response.kind === "Failed" && response.error}</FieldError>
  </section>;
}
