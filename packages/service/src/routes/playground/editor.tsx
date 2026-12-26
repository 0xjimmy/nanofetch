import type { Policy } from "@nanofetch/sdk";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { Panel } from "@/layout";
import { approvedRequest, sourceField, type ResponseField } from "./draft";
import type { usePreview } from "./preview";

type Props = {
  draft: Policy;
  raw: string | undefined;
  error: string | undefined;
  invalidJson: boolean;
  fields: ResponseField[];
  responseError: string | undefined;
  preview: ReturnType<typeof usePreview>;
  onChange: (draft: Policy) => void;
  onJson: (text: string) => void;
};

export function Editor({ draft, raw, error, invalidJson, fields, responseError, preview, onChange, onJson }: Props) {
  const { transport, program } = draft;
  const changeRequest = (next: Policy["transport"]) => onChange({ ...draft, transport: next });
  const approved = approvedRequest(transport);
  const response = preview.state;
  return <Tabs defaultValue="fields" class="min-w-0 gap-4">
    <TabsList aria-label="Policy editor">
      <TabsTrigger value="fields" disabled={invalidJson}>Editor</TabsTrigger>
      <TabsTrigger value="json">Policy JSON</TabsTrigger>
    </TabsList>
    <TabsContent value="fields" class="space-y-4">
      <Panel title="Request">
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
              placeholder="https://api.example.com/price" onInput={event => changeRequest({ ...transport, url: event.currentTarget.value })} />
          </Field>
        </div>
        {transport.method === "POST" && <Field>
          <FieldLabel for="body">Request body</FieldLabel>
          <Textarea id="body" rows={3} class="font-mono" value={transport.body}
            onInput={event => changeRequest({ ...transport, body: event.currentTarget.value })} />
        </Field>}
      </Panel>
      <Panel title="Response">
        <Field>
          <div class="flex items-center justify-between gap-2">
            <FieldLabel for="response">Response JSON</FieldLabel>
            <Button type="button" size="sm" variant="outline" disabled={!approved || response.kind === "Loading"}
              onClick={() => preview.load(transport)}>{response.kind === "Loading" ? "Fetching…" : "Fetch response"}</Button>
          </div>
          <Textarea id="response" rows={6} class="font-mono text-xs" spellcheck={false} value={response.text}
            aria-invalid={!!responseError} placeholder="Paste a JSON response" onInput={event => preview.paste(event.currentTarget.value)} />
          <FieldDescription>{!approved ? "Only exact catalog requests support fetch. Paste JSON for this request."
            : response.kind === "Fetched" ? "Fetched " + new Date(response.fetchedAtMs).toISOString() + " · Cached for up to 24 hours."
            : response.kind === "Example" ? "Catalog example. Fetch a response or paste JSON."
            : "Paste JSON to stop automatic updates."}</FieldDescription>
          <FieldError>{response.kind === "Failed" ? response.error : responseError}</FieldError>
        </Field>
      </Panel>
      <Panel title="Policy">
        {program.outputs.map((output, index) => {
          function update(next: typeof output) {
            const outputs = program.outputs.map((item, i) => i === index ? next : item);
            onChange({ ...draft, program: { ...program, outputs } });
          }
          return <div key={index} class="space-y-3">
            <div class="grid gap-3 sm:grid-cols-2">
              <Field class="min-w-0">
                <FieldLabel for={"name-" + index}>Output name</FieldLabel>
                <Input id={"name-" + index} value={output.name} onInput={event => update({ ...output, name: event.currentTarget.value })} />
              </Field>
              <Field class="min-w-0">
                <FieldLabel id={"path-" + index}>Response field</FieldLabel>
                <Select disabled={!fields.length} value={sourceField(output, fields)?.path ?? ""}
                  onValueChange={path => {
                    const field = fields.find(item => item.path === path);
                    if (field) update(field.output);
                  }}>
                  <SelectTrigger aria-labelledby={"path-" + index}><SelectValue placeholder="Select a field" /></SelectTrigger>
                  <SelectContent>{fields.map(item => <SelectItem key={item.path} value={item.path}>{item.path}</SelectItem>)}</SelectContent>
                </Select>
              </Field>
            </div>
            <Field>
              <FieldLabel for={"expr-" + index}>Expression</FieldLabel>
              <Input id={"expr-" + index} class="font-mono" spellcheck={false} value={output.expr}
                onInput={event => update({ ...output, expr: event.currentTarget.value })} />
            </Field>
            {program.outputs.length > 1 && <Button type="button" size="sm" variant="outline"
              onClick={() => onChange({ ...draft, program: { ...program, outputs: program.outputs.filter((_, i) => i !== index) } })}>
              Remove output
            </Button>}
          </div>;
        })}
        <Button type="button" variant="outline" size="sm" onClick={() => {
          let n = program.outputs.length + 1;
          while (program.outputs.some(output => output.name === "value" + n)) n++;
          const outputs = [...program.outputs, { name: "value" + n, solType: "string" as const, expr: "" }];
          onChange({ ...draft, program: { ...program, outputs } });
        }}>Add output</Button>
        <FieldDescription>Select a field to set its name, type and expression. Edit types, bindings and guards in Policy JSON.</FieldDescription>
      </Panel>
    </TabsContent>
    <TabsContent value="json">
      <Field>
        <FieldLabel for="policy">Policy JSON</FieldLabel>
        <Textarea id="policy" rows={24} class="font-mono leading-relaxed" spellcheck={false}
          value={raw ?? JSON.stringify(draft, null, 2)} aria-invalid={!!error} onInput={event => onJson(event.currentTarget.value)} />
      </Field>
    </TabsContent>
    <FieldError>{error}</FieldError>
  </Tabs>;
}
