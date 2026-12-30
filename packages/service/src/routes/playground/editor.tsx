import { batch, useSignal, type Signal } from "@preact/signals";
import { useRef } from "preact/hooks";
import { canonicalJson, parseStrictJson, type Policy } from "@nanofetch/sdk";
import { ChevronDown, Plus, X } from "@/lib/icons";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import {
  abiTupleSignature, abiTypeName, appendFields, buildGuardExprs, buildOutputExpr, detectTimestampField, formatValue,
  freshnessGuards, parseGuardRows, parseOutputCombo, previewTransport, shortFieldLabel,
  type evaluateDraft, type GuardRow, type MathOp, type Output, type OutputCombo, type ParseTransform, type ResponseField,
} from "./draft";
import { FieldTreePicker, JsonTree } from "./json-tree";
import { usePolicyHash, type usePreview } from "./preview";

type Props = {
  draft: Policy;
  custom: boolean;
  view: Signal<string>;
  raw: string | undefined;
  error: string | undefined;
  invalidJson: boolean;
  age: Signal<string>;
  unit: Signal<string>;
  ageMs: number | undefined;
  fields: ResponseField[];
  responseData: unknown;
  responseError: string | undefined;
  preview: ReturnType<typeof usePreview>;
  evaluation: (ReturnType<typeof evaluateDraft> & { at: number }) | undefined;
  onChange: (draft: Policy) => void;
  onJson: (text: string) => void;
};

const types = ["uint128", "uint256", "uint64", "uint32", "int256", "int32", "string", "bool", "address", "bytes32", "bytes"] as const satisfies readonly Output["type"][];

export function Editor(props: Props) {
  const { draft, custom, raw, error, invalidJson, preview, view, onChange, onJson } = props;
  const { transport, program } = draft;
  const { outputs } = program;
  const request = previewTransport(transport);

  const tab = useSignal(outputs.length ? "output" : "json");
  const refs = [...new Set([...Object.keys(program.bindings), ...outputs.filter(output => output.expr.trim()).map(output => output.name)])]
    .filter(name => /^[A-Za-z_]\w{0,63}$/.test(name) && !["observedAtMs", "true", "false"].includes(name));

  // The DSL resolves bindings, not output names. Share the selected calculation by name.
  function changeProgram(changes: Partial<Policy["program"]>, ref?: string) {
    const next = { ...program, ...changes };
    const source = outputs.find(item => item.name === ref);
    if (source && !Object.hasOwn(program.bindings, source.name)) {
      next.bindings = { ...next.bindings, [source.name]: source.expr };
    }
    onChange({ ...draft, program: next });
  }

  if (view.value === "json") {
    return <div class="space-y-3">
      <Textarea aria-label="Policy JSON" id="policy" rows={20} class="font-mono text-xs leading-relaxed" spellcheck={false}
        value={raw ?? JSON.stringify(draft, null, 2)} aria-invalid={!!error} onInput={event => onJson(event.currentTarget.value)} />
      <FieldError class="wrap-anywhere">{error}</FieldError>
      {invalidJson && <Button size="sm" variant="outline" onClick={() => onChange(draft)}>Restore previous draft</Button>}
    </div>;
  }

  return <div class="grid items-start gap-6 lg:grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)]">
    <div class="min-w-0 space-y-5">
      <RequestBar draft={draft} custom={custom} request={request} preview={preview} onChange={onChange} />
      <Outputs {...props} refs={refs} changeProgram={changeProgram} />
      <Guards {...props} refs={refs} changeProgram={changeProgram} />
    </div>
    <PreviewPanel {...props} request={request} tab={tab}
      onAdd={field => changeProgram({ outputs: appendFields(outputs, [field]) })} />
  </div>;
}

function RequestBar({ draft, custom, request, preview, onChange }: Pick<Props, "draft" | "custom" | "preview" | "onChange"> & {
  request: Policy["transport"] | undefined;
}) {
  const { transport } = draft;
  const editing = useSignal(custom || !transport.url);
  const expanded = editing.value || !transport.url;
  const change = (next: Policy["transport"]) => onChange({ ...draft, transport: next });

  function formatBody() {
    try { change({ ...transport, body: canonicalJson(parseStrictJson(transport.body ?? "")) }); } catch {}
  }

  if (!expanded) {
    return <div class="flex min-w-0 items-center gap-2">
      <Badge variant="secondary">{transport.method}</Badge>
      <code class="min-w-0 flex-1 truncate text-xs" title={transport.url}>{transport.url}</code>
      <Button variant="ghost" size="sm" onClick={() => { editing.value = true; }}>Edit</Button>
    </div>;
  }

  return <div class="space-y-3">
    <div class="flex items-center gap-2">
      <NativeSelect size="sm" aria-label="Method" class="w-20 shrink-0" value={transport.method}
        onChange={event => {
          const method = event.currentTarget.value;
          const { body, ...rest } = transport;
          change(method === "POST" ? { ...rest, method: "POST", body: body ?? "{}" } : { ...rest, method: "GET" });
        }}>
        <option value="GET">GET</option>
        <option value="POST">POST</option>
      </NativeSelect>
      <Input size="sm" id="request-url" aria-label="Public HTTPS URL" type="url" spellcheck={false} class="min-w-0 flex-1 font-mono text-xs" required
        value={transport.url} placeholder="https://api.example.com/price"
        onInput={event => change({ ...transport, url: event.currentTarget.value })} />
      <Button variant="outline" size="sm" disabled={!request || preview.state.kind === "Loading"} onClick={() => request && preview.load(request)}>
        Fetch
      </Button>
      {!custom && transport.url && <Button variant="ghost" size="sm" onClick={() => { editing.value = false; }}>Done</Button>}
    </div>
    {transport.method === "POST" && <Field>
      <div class="flex items-center justify-between gap-2">
        <FieldLabel for="body" class="text-xs">POST Body (JSON)</FieldLabel>
        <Button variant="ghost" size="xs" onClick={formatBody}>Format</Button>
      </div>
      <Textarea id="body" rows={3} class="font-mono text-xs" spellcheck={false} value={transport.body}
        onInput={event => change({ ...transport, body: event.currentTarget.value })} />
    </Field>}
  </div>;
}

interface BuilderProps extends Props {
  refs: string[];
  changeProgram: (changes: Partial<Policy["program"]>, ref?: string) => void;
}

function Outputs({ draft, evaluation, responseData, fields, refs, changeProgram }: BuilderProps) {
  const { outputs, bindings } = draft.program;
  const ids = useRef({ next: 0, map: new WeakMap<Output, number>() });
  function addBlank() {
    let n = outputs.length + 1;
    while (outputs.some(output => output.name === "value" + n)) n++;
    changeProgram({ outputs: [...outputs, { name: "value" + n, type: "string", expr: "" }] });
  }
  const signature = abiTupleSignature(outputs);
  return <section class="space-y-2">
    <div class="flex items-center gap-2">
      <h2 class="text-sm font-medium">Outputs</h2>
      <code class="min-w-0 truncate text-xs text-muted-foreground" title={signature}>{signature}</code>
      <Button class="ml-auto" size="sm" variant="ghost" onClick={addBlank}><Plus class="size-3" />Add</Button>
    </div>
    {!outputs.length ? <FieldDescription class="border border-dashed py-5 text-center text-xs">
      Select a value in JSON or click Add.
    </FieldDescription> : <div class="divide-y rounded-xs border">
      {outputs.map((output, index) => {
        const id = ids.current.map.get(output) ?? ++ids.current.next;
        ids.current.map.set(output, id);
        return <OutputRow outputs={outputs} fields={fields} key={id} output={output} index={index} data={responseData}
          refs={refs.filter(ref => ref !== output.name || Object.hasOwn(bindings, ref) && bindings[ref] !== output.expr)}
          value={evaluation?.kind === "success" ? formatValue(evaluation.values[output.name]) : undefined}
          diagnostic={evaluation?.kind === "error" && evaluation.index === index ? evaluation.message : undefined}
          update={(next, ref) => {
            ids.current.map.set(next, id);
            const shared = bindings[output.name] === output.expr && next.expr !== output.expr;
            changeProgram({
              outputs: outputs.map((item, i) => i === index ? next : item),
              bindings: shared ? { ...bindings, [output.name]: next.expr } : bindings,
            }, ref);
          }}
          remove={() => changeProgram({ outputs: outputs.filter((_, i) => i !== index) })} />;
      })}
    </div>}
  </section>;
}

const transforms = [
  ["raw", "Raw"], ["scale1", "×10¹"], ["scale6", "×10⁶"], ["scale8", "×10⁸"], ["scale18", "×10¹⁸"],
  ["trim", "Trim"], ["lower", "Lower"], ["upper", "Upper"], ["iso8601", "ISO → ms"],
  ["hex0x", "0x → bytes"], ["hex", "Hex → bytes"],
] as const satisfies readonly [ParseTransform, string][];
const operations = [
  ["none", "Single field"], ["+", "+ Add"], ["-", "− Subtract"], ["*", "× Multiply"], ["/", "÷ Divide"],
  ["avg", "avg Average"], ["min", "min"], ["max", "max"], ["concat", "concat Join"],
] as const satisfies readonly [MathOp, string][];

function OutputRow({ outputs, fields, output, index, data, refs, value, diagnostic, update, remove }: {
  outputs: Output[]; fields: ResponseField[]; output: Output; index: number; data: unknown; refs: string[]; value: string | undefined; diagnostic: string | undefined;
  update: (output: Output, ref?: string) => void; remove: () => void;
}) {
  const parsed = parseOutputCombo(output);
  const raw = useSignal(!parsed && !!output.expr);
  const combining = useSignal(!!parsed && parsed.op !== "none");
  const combo: OutputCombo = parsed ?? { left: "", op: "none", right: "", transform: "raw", type: output.type };
  const type = abiTypeName(output.type);
  const name = output.name || index + 1;
  const isConcat = combo.op === "concat";
  const isMath = combo.op !== "none" && !isConcat;
  const integer = /^u?int\d+$/.test(type);
  const custom = raw.value || (!parsed && !!output.expr);

  function uniqueName(candidate: string) {
    let next = candidate;
    for (let n = 2; outputs.some((item, i) => i !== index && item.name === next); n++) {
      next = candidate.slice(0, 64 - String(n).length) + n;
    }
    return next;
  }

  function apply(changes: Partial<OutputCombo>, ref?: string, nextName?: string) {
    const next = { ...combo, ...changes };
    const expr = next.left ? buildOutputExpr(next) : "";
    update({ ...output, name: nextName ?? output.name, type: next.type, expr }, ref);
  }

  function transformTo(transform: ParseTransform) {
    if (transform === "raw") {
      const field = fields.find(item => item.path === combo.left);
      const isStr = !isMath && (isConcat || field?.output.type === "string");
      return apply({ transform, type: isStr ? "string" : combo.type });
    }
    if (transform === "iso8601") return apply({ transform, op: "none", right: "", type: "uint64" });
    if (transform === "hex" || transform === "hex0x") {
      return apply({ transform, op: "none", right: "", type: type === "address" || type === "bytes32" || type === "bytes" ? combo.type : "bytes" });
    }
    if (transform.startsWith("scale")) {
      const nextType = integer ? combo.type : transform === "scale18" ? "uint256" : "uint128";
      return apply({ transform, op: isConcat ? "none" : combo.op, type: nextType });
    }
    apply({ transform, op: isMath ? "none" : combo.op, type: "string" });
  }

  function pickOp(op: MathOp) {
    if (op === "none") {
      combining.value = false;
      return apply({ op: "none", right: "" });
    }
    combining.value = true;
    if (op === "concat") {
      const right = isConcat && combo.right ? combo.right : '""';
      return apply({ op, right, type: "string", transform: combo.transform === "trim" || combo.transform === "lower" || combo.transform === "upper" ? combo.transform : "raw" });
    }
    const right = !isConcat && combo.right ? combo.right : (op === "*" || op === "/" ? "1" : op === "avg" || op === "min" || op === "max" ? combo.left : "0");
    apply({
      op, right,
      type: integer ? combo.type : "int256",
      transform: combo.transform.startsWith("scale") ? combo.transform : "raw",
    });
  }

  const showCombine = combining.value || combo.op !== "none";

  return <div class="space-y-2 p-3">
    <div class="flex flex-wrap items-center gap-2">
      <Input size="sm" aria-label={"Output name " + (index + 1)} value={output.name} placeholder="name"
        class="w-36 font-mono font-medium" onInput={event => update({ ...output, name: event.currentTarget.value })} />
      <NativeSelect size="sm" class="w-28" aria-label={"ABI type for " + name} value={type}
        onChange={event => {
          const next = types.find(item => item === event.currentTarget.value);
          if (!next) return;
          if (custom) return update({ ...output, type: next });
          const numeric = /^u?int\d+$/.test(next);
          const isBytes = next === "bytes" || next === "bytes32" || next === "address";
          const field = fields.find(item => item.path === combo.left);
          const hexTransform = String(field?.value ?? "").startsWith("0x") ? "hex0x" : "hex";
          apply({
            type: next,
            transform: isBytes ? hexTransform : numeric && combo.transform.startsWith("scale") ? combo.transform : "raw",
            op: numeric ? (isConcat ? "none" : combo.op) : next === "string" && isConcat ? "concat" : "none",
          });
        }}>
        {!types.some(item => item === type) && <option value={type}>{type}</option>}
        {types.map(item => <option key={item} value={item}>{item}</option>)}
      </NativeSelect>
      <span class="min-w-0 flex-1 truncate text-right font-mono text-xs text-muted-foreground" title={diagnostic ?? value}>
        {diagnostic ? <Badge variant="destructive">Error</Badge> : value ?? "—"}
      </span>
      {!custom && <Button variant={showCombine ? "secondary" : "ghost"} size="sm" disabled={!combo.left}
        onClick={() => {
          if (showCombine && combo.op === "none") combining.value = false;
          else if (showCombine) pickOp("none");
          else pickOp(type === "string" ? "concat" : "+");
        }}>
        {showCombine ? "Single" : "+ Combine"}
      </Button>}
      <Button variant="ghost" size="sm" disabled={custom && !!output.expr && !parsed}
        onClick={() => { raw.value = !custom; }}>
        {custom ? "Builder" : "Raw"}
      </Button>
      <Button variant="ghost" size="icon-sm" aria-label={"Remove output " + name} onClick={remove}><X class="size-3.5" /></Button>
    </div>

    {custom ? <Input size="sm" id={"expr-" + index} aria-label="Expression" class="font-mono"
      aria-invalid={!!diagnostic} spellcheck={false} value={output.expr} placeholder="$.price"
      onInput={event => update({ ...output, expr: event.currentTarget.value })} />
      : <div class="flex flex-wrap items-center gap-2">
        <div class="min-w-36 flex-1">
          <FieldTreePicker label={"Source field for " + name} data={data} value={combo.left} extraRefs={refs}
            onChange={(left, field) => {
              raw.value = false;
              const autoName = /^value\d+$/.test(output.name) && field ? uniqueName(field.output.name) : output.name;
              if (field && (!parsed || (!isMath && !isConcat && combo.transform === "raw"))) {
                update({ ...field.output, name: autoName });
              } else {
                const source = outputs.find(item => item.name === left);
                apply({ left, type: !parsed && source ? source.type : combo.type }, left, autoName);
              }
            }} />
        </div>
        {showCombine && <>
          <NativeSelect size="sm" class="w-32 shrink-0" aria-label={"Operation for " + name} value={combo.op}
            onChange={event => {
              const op = operations.find(([key]) => key === event.currentTarget.value)?.[0];
              if (op) pickOp(op);
            }}>
            {operations.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </NativeSelect>
          {combo.op !== "none" && <div class="min-w-36 flex-1">
            <FieldTreePicker label={"Second operand for " + name} data={data} value={combo.right}
              extraRefs={refs} allowLiteral numericOnly={!isConcat}
              onChange={right => apply({ right }, right)} />
          </div>}
        </>}
        <NativeSelect size="sm" aria-label={"Transform for " + name} class="w-28 shrink-0"
          value={combo.transform} disabled={!combo.left}
          onChange={event => {
            const entry = transforms.find(([key]) => key === event.currentTarget.value);
            if (entry) transformTo(entry[0]);
          }}>
          {transforms.map(([key, label]) => {
            if (isMath && key !== "raw" && !key.startsWith("scale")) return null;
            if (isConcat && key !== "raw" && key !== "trim" && key !== "lower" && key !== "upper") return null;
            return <option key={key} value={key}>{label}</option>;
          })}
        </NativeSelect>
      </div>}
    <FieldError class="text-xs wrap-anywhere">{diagnostic}</FieldError>
  </div>;
}

function Guards({ draft, age, unit, ageMs, fields, responseData, evaluation, onChange, view, refs, changeProgram }: BuilderProps) {
  const { transport, program } = draft;
  const { requires } = program;
  const rows = parseGuardRows(requires);
  const expanded = useSignal(false);
  const failed = evaluation?.kind === "error" ? evaluation.guardIndex : undefined;
  const guarded = new Set(rows.flatMap(row => row.kind === "fresh" ? [row.left] : []));
  const timestamp = detectTimestampField(fields.filter(field => !guarded.has(field.path)));
  const add = (exprs: string[]) => changeProgram({ requires: [...requires, ...exprs] });
  function addGuard() {
    const source = fields[0];
    if (!source) return add([""]);
    const right = source.output.type === "string" ? JSON.stringify(source.value) : String(source.value);
    add(buildGuardExprs({ kind: "compare", left: source.path, op: "==", right, indices: [] }));
  }

  return <section class="space-y-3 border-t pt-4">
    <div class="flex flex-wrap items-center gap-2">
      <FieldLabel for="age">Maximum age</FieldLabel>
      <Input size="sm" id="age" class="w-20 font-mono" type="number" min="0" step="any" required value={age.value}
        aria-invalid={!ageMs} onInput={event => { age.value = event.currentTarget.value; }} />
      <NativeSelect size="sm" class="w-28" aria-label="Age unit" value={unit.value}
        onChange={event => { unit.value = event.currentTarget.value; }}>
        <option value="ms">ms</option>
        <option value="s">seconds</option>
        <option value="min">minutes</option>
        <option value="h">hours</option>
      </NativeSelect>
      {timestamp && <Button size="sm" variant="ghost" class="ml-auto" title={shortFieldLabel(timestamp.path)}
        onClick={() => add(freshnessGuards(timestamp.path))}>
        <Plus class="size-3" />Freshness guard
      </Button>}
    </div>
    <FieldError>{!ageMs && "Enter a positive age in whole milliseconds."}</FieldError>

    <details class="group text-sm" open={expanded.value || failed !== undefined}
      onToggle={event => { expanded.value = event.currentTarget.open; }}>
      <summary class="flex cursor-pointer list-none items-center gap-2 py-1 text-xs text-muted-foreground">
        <ChevronDown class="size-3 -rotate-90 group-open:rotate-0" />
        Guards ({rows.length}) · Timeout {transport.timeoutMs / 1000}s
      </summary>
      <div class="mt-3 space-y-2">
        {rows.map((row, i) => {
          const index = Math.min(...row.indices);
          const fail = failed !== undefined && row.indices.includes(failed);
          function replace(exprs: string[], ref?: string) {
            const next = requires.flatMap((expr, j) => {
              const position = row.indices.indexOf(j);
              if (position === -1) return [expr];
              if (exprs.length === row.indices.length) return [exprs[position]!];
              return j === index ? exprs : [];
            });
            changeProgram({ requires: next }, ref);
          }
          return <div key={index} class="flex items-center gap-1.5">
            <GuardEditor row={row} data={responseData} refs={refs} expr={requires[index]!}
              update={(next, ref) => replace(buildGuardExprs(next), ref)} />
            {fail ? <Badge variant="destructive">Fail</Badge>
              : (evaluation?.kind === "success" || failed !== undefined && Math.max(...row.indices) < failed) &&
                <Badge variant="secondary">Pass</Badge>}
            <Button size="sm" variant="ghost" class="w-8" aria-label={"Remove guard " + (i + 1)}
              onClick={() => replace([])}><X class="size-3.5" /></Button>
          </div>;
        })}
        <Button size="sm" variant="ghost" onClick={addGuard}><Plus class="size-3" />Add guard</Button>
        <div class="flex flex-wrap items-center justify-between gap-2 border-t pt-2">
          <label class="flex items-center gap-2 text-xs text-muted-foreground">
            Request timeout (ms)
            <Input size="sm" id="timeout" class="w-24 font-mono" type="number" min="1" max={draft.time.maxRequestDurationMs}
              value={transport.timeoutMs} onInput={event => onChange({ ...draft, transport: { ...transport, timeoutMs: Number(event.currentTarget.value) } })} />
          </label>
          {!!Object.keys(program.bindings).length &&
            <Button size="sm" variant="ghost" onClick={() => { view.value = "json"; }}>Edit bindings in JSON</Button>}
        </div>
      </div>
    </details>
  </section>;
}

const operators = ["==", "!=", ">", ">=", "<", "<="] as const;

function GuardEditor({ row, data, refs, expr, update }: {
  row: GuardRow; data: unknown; refs: string[]; expr: string; update: (row: GuardRow, ref?: string) => void;
}) {
  const raw = useSignal(false);
  if (row.kind === "raw" || raw.value) {
    return <Input size="sm" class="min-w-0 flex-1 font-mono" aria-label="Guard expression" placeholder='$.symbol == "BTC"'
      value={expr} spellcheck={false} onInput={event => {
        raw.value = true;
        update({ kind: "raw", expr: event.currentTarget.value, indices: row.indices });
      }} onBlur={() => { raw.value = false; }} />;
  }
  const { left, indices } = row;
  const fresh = row.kind === "fresh";
  function setLiteral(text: string) {
    if (row.kind !== "compare") return;
    const value = text.trim();
    const right = /^(?:true|false|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|".*")$/.test(value)
      ? value : JSON.stringify(value);
    update({ ...row, right });
  }
  return <div class="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_5rem_minmax(0,1fr)] items-center gap-1.5">
    <FieldTreePicker label="Guard field" data={data} value={left} extraRefs={refs}
      onChange={value => update({ ...row, left: value }, value)} />
    <NativeSelect size="sm" class="px-1" aria-label="Guard operator" value={fresh ? "fresh" : row.op}
      onChange={event => {
        const value = event.currentTarget.value;
        if (value === "raw") { raw.value = true; return; }
        if (value === "fresh") return update({ kind: "fresh", left, maxAgeSeconds: 60, indices });
        const op = operators.find(item => item === value);
        if (!op) return;
        let right = fresh ? "0" : row.right;
        if (op !== "==" && op !== "!=" && /^"-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?"$/.test(right)) {
          right = right.slice(1, -1);
        }
        update({ kind: "compare", left, op, right, indices });
      }}>
      {operators.map(op => <option key={op} value={op}>{op}</option>)}
      <option value="fresh">fresh ≤</option>
      {!fresh && <option value="raw">Raw expr</option>}
    </NativeSelect>
    {fresh ? <label class="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
      <Input size="sm" class="px-1.5 font-mono" type="number" min="1" step="1" aria-label="Freshness in seconds"
        value={row.maxAgeSeconds} onChange={event => update({ ...row, maxAgeSeconds: Number(event.currentTarget.value) })} />s
    </label> : <FieldTreePicker label="Guard value" data={data} extraRefs={refs} value={row.right} allowLiteral
      editLiteral={setLiteral} onChange={(value, field) => {
        if (field || refs.includes(value)) update({ ...row, right: value }, value);
        else setLiteral(value);
      }} />}
  </div>;
}

function PreviewPanel({ draft, error, fields, responseData, evaluation, preview, responseError, request, tab, onAdd }: Props & {
  request: Policy["transport"] | undefined; tab: Signal<string>; onAdd: (field: ResponseField) => void;
}) {
  const { outputs } = draft.program;
  const sample = preview.state;
  const hash = usePolicyHash(draft, !!error);
  const query = useSignal("");
  const editingJson = useSignal(false);
  const status = sample.kind === "Fetched" ? "Live · cached" : sample.kind === "Loading" ? "Fetching…"
    : sample.kind === "Pasted" && !sample.text.trim() ? "Empty" : sample.kind;
  const paths = new Set<string>();
  for (const output of outputs) {
    const combo = parseOutputCombo(output);
    if (combo) {
      paths.add(combo.left);
      if (combo.op !== "none") paths.add(combo.right);
    }
  }

  return <aside class="min-w-0 rounded-xs border lg:sticky lg:top-[calc(var(--header-height)+1.5rem)]">
    <Tabs value={tab} class="gap-0">
      <div class="flex flex-wrap items-center gap-2 border-b px-3 py-1.5">
        <TabsList variant="line" aria-label="Preview">
          <TabsTrigger class="text-xs" value="output">Output</TabsTrigger>
          <TabsTrigger class="text-xs" value="json">JSON</TabsTrigger>
        </TabsList>
        <span class="ml-auto text-xs text-muted-foreground" role="status">{status}</span>
        <Button variant="outline" size="xs" disabled={!request || sample.kind === "Loading"} onClick={() => {
          if (request) {
            editingJson.value = false;
            query.value = "";
            preview.load(request);
          }
        }}>{sample.kind === "Failed" ? "Retry" : "Fetch"}</Button>
      </div>

      {(sample.kind === "Failed" || responseError) && <div class="border-b px-3 py-2">
        <FieldError class="wrap-anywhere">{sample.kind === "Failed" ? sample.error : responseError}</FieldError>
      </div>}
      <TabsContent value="output" class="space-y-4 p-3">
        {tab.value === "output" && (evaluation?.kind === "success" ? <>
          <dl class="max-h-[50vh] divide-y overflow-auto">
            {outputs.map(output => <div key={output.name} class="flex items-center justify-between gap-2 py-2 font-mono text-xs">
              <dt class="flex min-w-0 items-center gap-1.5">
                <strong class="truncate">{output.name}</strong>
                <Badge variant="secondary">{abiTypeName(output.type)}</Badge>
              </dt>
              <dd class="min-w-0 truncate font-medium" title={formatValue(evaluation.values[output.name])}>
                {formatValue(evaluation.values[output.name])}
              </dd>
            </div>)}
          </dl>
          <details class="border-t pt-2 text-xs">
            <summary class="cursor-pointer text-muted-foreground">ABI payload &amp; policy hash</summary>
            <div class="mt-2 space-y-2">
              <code class="block max-h-24 overflow-auto border bg-muted/40 p-2 text-[11px] break-all">{evaluation.payload}</code>
              {hash && <div class="flex items-center gap-1.5">
                <code class="min-w-0 flex-1 truncate text-[11px]" title={hash}>{hash}</code>
                <CopyButton value={hash} size="icon-xs" aria-label="Copy policy hash" />
              </div>}
            </div>
          </details>
        </> : evaluation?.kind === "error" ? <Alert variant="destructive" class="text-xs wrap-anywhere">{evaluation.message}</Alert>
          : <FieldDescription class="text-xs">
            {fields.length && !outputs.length ? "Select a value in JSON." : "Fetch a response or paste a sample in JSON."}
          </FieldDescription>)}
        <p class="text-[11px] text-muted-foreground">Unsigned preview</p>
      </TabsContent>
      <TabsContent value="json" class="space-y-3 p-3">
        {tab.value === "json" && <>
          <div class="flex items-center justify-between gap-2">
            {editingJson.value ? <span class="text-xs text-muted-foreground">Paste sample JSON</span>
              : <Input size="sm" type="search" id="inspector-field-search" aria-label="Search response fields"
                placeholder="Filter fields…" value={query.value} onInput={event => { query.value = event.currentTarget.value; }} />}
            <Button variant="ghost" size="sm" onClick={() => { editingJson.value = !editingJson.value; }}>
              {editingJson.value ? "Show tree" : "Paste raw"}
            </Button>
          </div>
          {editingJson.value ? <Textarea aria-label="Response JSON" id="response-json" rows={10} class="font-mono text-xs"
            spellcheck={false} value={sample.text} aria-invalid={!!responseError} placeholder='{"price":"50000.00"}'
            onInput={event => preview.paste(event.currentTarget.value)} />
            : <div class="max-h-[55vh] overflow-auto">
              <JsonTree data={responseData} query={query.value} selectedPaths={paths} onSelect={onAdd} />
            </div>}
        </>}
      </TabsContent>
    </Tabs>
  </aside>;
}
