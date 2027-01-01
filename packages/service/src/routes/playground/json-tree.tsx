import { batch, useSignal } from "@preact/signals";
import { useId, useLayoutEffect, useMemo, useRef } from "preact/hooks";
import { Check, ChevronDown, Plus } from "@/lib/icons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { responseTree, shortFieldLabel, type ResponseField, type ResponseNode } from "./draft";

export interface JsonTreeProps {
  data: unknown;
  query?: string;
  selectedPaths?: ReadonlySet<string>;
  activePath?: string;
  onSelect: (field: ResponseField) => void;
  compact?: boolean;
}

function filterTree(node: ResponseNode, term: string): ResponseNode | undefined {
  if (!term || node.path.toLowerCase().includes(term)) return node;
  if (node.kind === "leaf") return node.text.toLowerCase().includes(term) ? node : undefined;
  const children = node.children.flatMap(child => filterTree(child, term) ?? []);
  if (children.length) return { ...node, children };
}

export function JsonTree(props: JsonTreeProps) {
  const { data, query, compact } = props;
  const root = useMemo(() => responseTree(data).root, [data]);
  const term = query?.trim().toLowerCase() ?? "";
  const tree = useMemo(() => filterTree(root, term), [root, term]);
  if (data === undefined || !tree) return <p class="p-2 text-xs text-muted-foreground">
    {data === undefined ? "No response yet." : "No matching fields."}
  </p>;
  return <div class={compact ? "font-mono text-[11px] leading-5" : "font-mono text-xs leading-6"}>
    <TreeRow key={term ? "filtered" : "all"} node={tree} depth={0} comma="" options={props} />
  </div>;
}

function TreeRow({ node, depth, comma, options }: {
  node: ResponseNode; depth: number; comma: string; options: JsonTreeProps;
}) {
  const { key, path } = node;
  const { compact, activePath, selectedPaths, query, onSelect } = options;
  const prefix = key === undefined ? "" : JSON.stringify(key) + ": ";
  const style = { paddingLeft: depth * (compact ? 10 : 14) + 4 };
  const row = "group flex w-full cursor-pointer items-center gap-1 rounded-xs pr-1 text-left hover:bg-muted focus-visible:bg-muted";
  if (node.kind === "leaf") {
    const { field, text } = node;
    const selected = activePath === path || selectedPaths?.has(path);
    return <button type="button" style={style} title={path} disabled={!field}
      class={row + " disabled:cursor-default disabled:text-muted-foreground" + (activePath === path ? " bg-muted" : "")}
      onClick={() => field && onSelect(field)}>
      <span class="min-w-0 flex-1 truncate pl-4">
        {prefix}<span class={text.startsWith('"') ? "text-muted-foreground" : ""}>{text}</span>{comma}
      </span>
      {selected ? <Check class="size-3 text-muted-foreground" /> : field &&
        <Plus class="size-3 text-muted-foreground opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100" />}
    </button>;
  }
  const { array, children, more } = node;
  const open = array ? "[" : "{";
  const close = array ? "]" : "}";
  if (!children.length && !more) return <div style={style}><span class="pl-4">{prefix}{open}{close}{comma}</span></div>;
  return <details open={depth <= 3 || !!query?.trim() || !!activePath?.startsWith(path)}>
    <summary style={style} class={row + " list-none [&::-webkit-details-marker]:hidden"}>
      <ChevronDown class="size-3 shrink-0 -rotate-90 text-muted-foreground in-[details[open]>summary]:rotate-0" />
      <span class="truncate">{prefix}{open}<span class="in-[details[open]>summary]:hidden">…{close}{comma}</span></span>
    </summary>
    {children.map((child, i) => <TreeRow key={child.path} node={child} depth={depth + 1}
      comma={i + 1 < children.length || more ? "," : ""} options={options} />)}
    {!!more && <div style={style} class="text-muted-foreground">
      <span class="pl-6">… {typeof more === "number" ? more + " more" : "more fields"}</span>
    </div>}
    <div style={style}><span class="pl-4">{close}{comma}</span></div>
  </details>;
}

interface FieldTreePickerProps {
  data: unknown;
  label: string;
  value: string;
  extraRefs?: readonly string[];
  allowLiteral?: boolean;
  numericOnly?: boolean;
  editLiteral?: (value: string) => void;
  onChange: (value: string, field?: ResponseField) => void;
}

export function FieldTreePicker({ data, label, value, extraRefs = [], allowLiteral, numericOnly, editLiteral, onChange }: FieldTreePickerProps) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const open = useSignal(false);
  const query = useSignal("");
  const literal = useSignal("");
  const inline = editLiteral && !value.startsWith("$") && !extraRefs.includes(value);
  const trigger = useRef<HTMLButtonElement>(null);
  function close() {
    open.value = false;
    trigger.current?.focus();
  }
  function choose(next: string, field?: ResponseField) {
    batch(() => {
      onChange(next, field);
      close();
    });
  }

  useLayoutEffect(() => {
    if (!open.value) return;
    const container = root.current!;
    const menu = panel.current!;
    function position() {
      const rect = container.getBoundingClientRect();
      const below = innerHeight - rect.bottom;
      const above = below < 300 && rect.top > below;
      menu.style.left = Math.max(8, Math.min(rect.left, innerWidth - menu.offsetWidth - 8)) + "px";
      menu.style.maxHeight = Math.max(100, (above ? rect.top : below) - 16) + "px";
      menu.style.top = above ? "auto" : rect.bottom + 4 + "px";
      menu.style.bottom = above ? innerHeight - rect.top + 4 + "px" : "auto";
    }
    function outside(event: Event) {
      if (event.target instanceof Node && !container.contains(event.target)) open.value = false;
    }
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        close();
      }
    }
    position();
    menu.querySelector("input")?.focus({ preventScroll: true });
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape);
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
    };
  }, [open.value]);

  return <div ref={root} class="flex min-w-0 items-center">
    {inline && <Input size="sm" class="rounded-r-none border-r-0 px-1.5 font-mono" aria-label={label} title={value}
      spellcheck={false} value={value} onChange={event => editLiteral(event.currentTarget.value)} />}
    <Button ref={trigger} type="button" variant="outline" size="sm" title={value || label} aria-label={inline ? "Choose " + label : label}
      aria-expanded={open.value} aria-controls={open.value ? id : undefined}
      class={inline ? "h-8 min-h-8 w-6 rounded-l-none has-[>svg]:px-1" :
        "h-8 min-h-8 w-full justify-between gap-1 px-2 font-mono text-xs has-[>svg]:px-2"}
      onClick={() => batch(() => {
        query.value = "";
        literal.value = allowLiteral && !value.startsWith("$") && !extraRefs.includes(value) ? value : "";
        open.value = !open.value;
      })}>
      {!inline && <span class="truncate">{shortFieldLabel(value) || "Select field"}</span>}
      <ChevronDown class="size-3 text-muted-foreground" />
    </Button>
    {open.value && <div ref={panel} id={id} class="fixed z-30 flex w-80 max-w-[calc(100vw-1rem)] flex-col gap-2 overflow-auto rounded-xs border bg-popover p-2 shadow-md">
      <Input size="sm" type="search" class="shrink-0" aria-label="Filter fields" placeholder="Filter fields…" value={query.value}
        onInput={event => { query.value = event.currentTarget.value; }} />
      <div class="max-h-60 min-h-12 overflow-auto">
        <JsonTree compact data={data} query={query.value} activePath={value} onSelect={field => choose(field.path, field)} />
      </div>
      {!!extraRefs.length && <div class="max-h-28 shrink-0 overflow-auto border-t pt-2">
        <div class="mb-1 text-xs text-muted-foreground">Outputs &amp; bindings</div>
        {extraRefs.filter(ref => ref.toLowerCase().includes(query.value.trim().toLowerCase())).map(ref =>
          <button type="button" key={ref} class="flex w-full items-center justify-between rounded-xs px-1 py-1 font-mono text-xs hover:bg-muted"
            onClick={() => choose(ref)}>{ref}{ref === value && <Check class="size-3" />}</button>)}
      </div>}
      {allowLiteral && <form class="flex shrink-0 items-center gap-1 border-t pt-2" onSubmit={event => {
        event.preventDefault();
        const text = literal.value.trim();
        if (text) choose(text);
      }}>
        <Input size="sm" aria-label="Literal value" class="font-mono text-xs" placeholder="or enter value" required
          pattern={numericOnly ? "-?[0-9]+(\\.[0-9]+)?([eE][+\\-]?[0-9]+)?" : undefined}
          value={literal.value} onInput={event => { literal.value = event.currentTarget.value; }} />
        <Button size="sm" type="submit" variant="ghost" aria-label="Use value"><Check class="size-3" /></Button>
      </form>}
    </div>}
  </div>;
}
