import { parsePolicy, type Policy } from "@nanofetch/sdk";
import { ArrowLeft, RotateCcw } from "@/lib/icons";
import { FeedGlyph } from "@/components/feed-glyph";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { changeEndpoint, previewTarget, targets, type Template } from "./draft";

type Props = {
  template: Template;
  draft: Policy;
  unit: string;
  raw: string | undefined;
  error: string | undefined;
  onChange: (draft: Policy, unit?: string) => void;
  onJson: (text: string, policy?: Policy) => void;
  onBack: () => void;
  onReset: () => void;
};

export function Editor({ template, draft, unit, raw, error, onChange, onJson, onBack, onReset }: Props) {
  const { transport, program } = draft;
  const options = targets(template);
  const target = previewTarget(template, draft);
  const changeRequest = (next: Policy["transport"]) => onChange({ ...draft, transport: next });

  return <div class="min-w-0 space-y-5">
    <div class="flex items-center justify-between gap-2">
      <Button type="button" variant="link" class="px-0" onClick={onBack}><ArrowLeft />Change source</Button>
      <Button type="button" variant="ghost" size="sm" onClick={onReset}><RotateCcw />Reset</Button>
    </div>
    <h1 class="flex items-center gap-3 text-3xl">
      <FeedGlyph class="size-10" feed={template.kind === "feed" ? template.feed : { label: "Custom API" }} />
      {template.kind === "feed" ? template.feed.label : "Custom API"}
    </h1>
    <Tabs defaultValue="fields" class="gap-5">
      <TabsList aria-label="Policy editor">
        <TabsTrigger value="fields" disabled={raw !== undefined && !!error}>Request &amp; policy</TabsTrigger>
        <TabsTrigger value="json">Policy JSON</TabsTrigger>
      </TabsList>
      <TabsContent value="fields" class="space-y-5">
        <div class="grid grid-cols-[6rem_minmax(0,1fr)] gap-3">
          <Field>
            <FieldLabel id="method-label">Method</FieldLabel>
            <Select value={transport.method} onValueChange={method => {
              const { body, ...rest } = transport;
              changeRequest(method === "POST"
                ? { ...rest, method: "POST", body: body ?? "{}" } : { ...rest, method: "GET" });
            }}>
              <SelectTrigger aria-labelledby="method-label"><SelectValue placeholder={transport.method} /></SelectTrigger>
              <SelectContent>
                <SelectItem value="GET">GET</SelectItem>
                <SelectItem value="POST">POST</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          <Field class="min-w-0">
            <FieldLabel for="url">Public HTTPS URL</FieldLabel>
            <Input id="url" type="url" spellcheck={false} class="font-mono" required value={transport.url}
              placeholder="https://api.example.com/price" aria-invalid={error?.startsWith("Enter an HTTPS")}
              onInput={event => {
                const next = changeEndpoint(template, draft, event.currentTarget.value);
                onChange(next, next.program === draft.program ? unit : previewTarget(template, next)?.unit);
              }} />
          </Field>
        </div>
        {transport.method === "POST" && <Field>
          <FieldLabel for="body">Request body</FieldLabel>
          <Textarea id="body" rows={3} class="font-mono" value={transport.body}
            onInput={event => changeRequest({ ...transport, body: event.currentTarget.value })} />
        </Field>}
        <div class="grid grid-cols-[minmax(0,2fr)_minmax(0,1fr)] gap-3">
          <Field class="min-w-0">
            <FieldLabel id="path-label">Target field</FieldLabel>
            <Select value={target?.path ?? ""} onValueChange={path => {
              const next = options.find(item => item.path === path);
              if (next) onChange({ ...draft, program: next.program }, next.unit);
            }}>
              <SelectTrigger aria-labelledby="path-label"><SelectValue placeholder={target?.path ?? "Custom program"} /></SelectTrigger>
              <SelectContent>
                {options.map(item => <SelectItem key={item.path} value={item.path}>{item.path}</SelectItem>)}
              </SelectContent>
            </Select>
          </Field>
          <Field class="min-w-0">
            <FieldLabel for="unit">Display unit</FieldLabel>
            <Input id="unit" value={unit} onInput={event => onChange(draft, event.currentTarget.value)} />
          </Field>
        </div>
        {program.outputs.map((output, index) => <Field key={index}>
          <FieldLabel for={"expr-" + index}>Expression for {output.name}</FieldLabel>
          <Input id={"expr-" + index} class="font-mono" spellcheck={false} value={output.expr} onInput={event => {
            const expr = event.currentTarget.value;
            const outputs = program.outputs.map((item, i) => i === index ? { ...item, expr } : item);
            onChange({ ...draft, program: { ...program, outputs } });
          }} />
        </Field>)}
      </TabsContent>
      <TabsContent value="json">
        <Field>
          <FieldLabel for="policy">Policy JSON</FieldLabel>
          <Textarea id="policy" rows={16} class="font-mono leading-relaxed" spellcheck={false}
            value={raw ?? JSON.stringify(draft, null, 2)} aria-invalid={!!error} onInput={event => {
              const text = event.currentTarget.value;
              let parsed: Policy;
              try { parsed = parsePolicy(JSON.parse(text)); }
              catch { onJson(text); return; }
              onJson(text, parsed);
            }} />
        </Field>
      </TabsContent>
    </Tabs>
    {error && <p role="alert" class="text-sm text-destructive">{error}</p>}
  </div>;
}
