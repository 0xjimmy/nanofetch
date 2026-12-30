import {
  evaluatePolicy, parsePolicy, parseResponse as parseExactResponse, PolicyError, ResponseNumber, serializeRequest,
  type AbiField, type AbiType, type Policy, type TrackedFeed,
} from "@nanofetch/sdk";
import type { browserClient } from "@/layout";
import { previewSources } from "../../catalog";

export type Template =
  | { kind: "feed"; feed: TrackedFeed; policy: Policy }
  | { kind: "preset"; label: string; provider: string; policy: Policy }
  | { kind: "custom"; policy: Policy };

export async function feedTemplate(api: ReturnType<typeof browserClient>, feed: TrackedFeed): Promise<Template> {
  return { kind: "feed", feed, policy: await api.getPolicy(feed.policyHash) };
}

export function customTemplate(url: string): Template {
  const entry = previewSources.find(item => item.policy.transport.method === "GET" && item.policy.transport.url === url);
  if (entry) return { kind: "custom", policy: entry.policy };
  return { kind: "custom", policy: {
    version: 1,
    transport: { method: "GET", url, pqHybridTls: false, maxHeaderBytes: 16384, maxBodyBytes: 65536, timeoutMs: 10000 },
    program: { dslVersion: 1, bindings: {}, requires: [], outputs: [] },
    time: { maxRequestDurationMs: 10000 },
  } };
}

export { approvedRequest } from "../../catalog";

// A preview needs a valid request before the user can select any outputs.
export function previewTransport(transport: Policy["transport"]) {
  try {
    serializeRequest(transport);
    if (/(?:^|\.)(?:localhost|local|internal|home\.arpa)$/.test(new URL(transport.url).hostname)) return;
    return transport;
  } catch { return undefined; }
}

export function validateDraft(draft: Policy) {
  if (!draft.transport.url.trim()) return "Enter a public HTTPS URL.";
  try {
    if (!draft.program.outputs.length) {
      serializeRequest(draft.transport);
      return "Select a response field or add an output.";
    }
    if (draft.program.outputs.some(output => !output.expr.trim())) return "Enter an expression for each output.";
    parsePolicy(draft);
  } catch (error) {
    if (error instanceof PolicyError && error.path === "policy.transport.url") {
      return "Enter a public HTTPS URL with a lower-case host and an absolute path.";
    }
    return error instanceof Error ? error.message : "Check the policy fields.";
  }
}

export function parseDraft(text: string) {
  return parsePolicy(text);
}

export function parseExactJson(text: string) {
  return parseExactResponse(text);
}

export function parseResponse(text: string) {
  return responseFields(parseExactJson(text));
}

export type Output = Policy["program"]["outputs"][number];
export type ResponseField = { path: string; value: string | number | boolean; output: Output };

export type ResponseNode = { path: string; key: string | undefined } & (
  | { kind: "leaf"; text: string; field: ResponseField | undefined }
  | { kind: "branch"; array: boolean; children: ResponseNode[]; more: number | boolean }
);

function inferField(value: unknown, path: string, name: string): ResponseField | undefined {
  if (typeof value === "string" || typeof value === "boolean") {
    return { path, value, output: { name, type: typeof value === "string" ? "string" : "bool", expr: path } };
  }
  const token = value instanceof ResponseNumber ? value.source : value;
  if (typeof token !== "string" && !(typeof token === "number" && Math.abs(token) <= Number.MAX_SAFE_INTEGER)) return;
  const integer = /^-?\d+$/.test(String(token));
  const type = String(token).startsWith("-") ? "int256" : integer ? "uint256" : "uint128";
  const expr = integer ? `${type}(${path})` : `${type}(decimal(${path}) * 10**8)`;
  return { path, value: token, output: { name, type, expr } };
}

// Count empty containers too. A response can contain many arrays with no scalar fields.
export function responseTree(data: unknown) {
  const fields: ResponseField[] = [];
  let nodes = 0;
  let leaves = 0;
  const full = () => leaves >= 120 || nodes >= 480;
  function visit(value: unknown, path: string, name: string, depth: number, key?: string): ResponseNode {
    nodes++;
    if (!value || typeof value !== "object" || value instanceof ResponseNumber) {
      leaves++;
      const field = reference.test(path) ? inferField(value, path, name) : undefined;
      if (field) fields.push(field);
      const text = value instanceof ResponseNumber ? value.source : JSON.stringify(value) ?? "";
      return { kind: "leaf", key, path, text, field };
    }
    const children: ResponseNode[] = [];
    if (Array.isArray(value)) {
      for (let i = 0; depth < 12 && i < Math.min(24, value.length) && !full(); i++) {
        children.push(visit(value[i], path + "[" + i + "]", name, depth + 1));
      }
      return { kind: "branch", key, path, children, array: true, more: value.length - children.length };
    }
    let more = false;
    for (const prop in value) {
      if (!Object.hasOwn(value, prop)) continue;
      if (depth >= 12 || full()) { more = true; break; }
      const suffix = /^[A-Za-z_]\w{0,63}$/.test(prop) ? "." + prop : "[" + JSON.stringify(prop) + "]";
      children.push(visit(Reflect.get(value, prop), path + suffix, prop, depth + 1, prop));
    }
    return { kind: "branch", key, path, children, array: false, more };
  }
  return { root: visit(data, "$", "value", 0), fields };
}

export function responseFields(data: unknown) {
  return responseTree(data).fields;
}

export function maximumAge(value: string, unit: string) {
  const factor = { ms: 1, s: 1000, min: 60000, h: 3600000 }[unit];
  const ms = Number(value) * (factor ?? 0);
  return Number.isSafeInteger(ms) && ms > 0 && ms < Date.now() ? ms : undefined;
}

// Recognize editable casts without rewriting arbitrary expressions.
const integerCast = /^u?int\d+\((?:decimal\(([^)]+)\)(?:\s*\*\s*10\s*\*\*\s*(\d+))?|([^()]+))\)$/;
const decimal = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

export function evaluateDraft(policy: Policy, text: string, observedAtMs: number) {
  try {
    const { payload, values } = evaluatePolicy(policy, text, observedAtMs);
    return { kind: "success", payload, values } as const;
  } catch (error) {
    const path = error instanceof PolicyError ? error.path : "";
    const index = /outputs\[(\d+)\]/.exec(path)?.[1];
    const guardIndex = /requires\[(\d+)\]/.exec(path)?.[1];
    return {
      kind: "error", message: error instanceof Error ? error.message : "Cannot evaluate the sample.",
      index: index === undefined ? undefined : Number(index),
      guardIndex: guardIndex === undefined ? undefined : Number(guardIndex),
    } as const;
  }
}

export function formatValue(value: unknown) {
  return typeof value === "bigint" ? String(value)
    : JSON.stringify(value, (_, item) => typeof item === "bigint" ? String(item) : item);
}

function transformSource(output: Output) {
  const path = sourcePath(output);
  if (path) return path;
  // Market presets can read a price through a binding, for example ctx.markPx.
  const cast = integerCast.exec(output.expr);
  const binding = cast?.[1] ?? cast?.[3];
  return binding && /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*|\[\d+\])*$/.test(binding) ? binding : undefined;
}

export function scalePresets(output: Output, fields: readonly ResponseField[]) {
  const path = transformSource(output);
  if (!path) return [];
  const field = fields.find(item => item.path === path);
  const numeric = field ? decimal.test(String(field.value)) : integerCast.test(output.expr) || /^u?int\d+$/.test(String(output.type));
  const isString = (field?.output.type ?? output.type) === "string";
  if (!numeric && !isString) return [];

  function preset(label: string, type: AbiType, expr: string) {
    const active = type === output.type && expr.replace(/\s/g, "") === output.expr.replace(/\s/g, "");
    return { label, type, expr, active };
  }
  if (!numeric) return [preset("Raw", "string", path), preset("Trim", "string", `trim(${path})`)];

  // Exact JSON number tokens also have string values. Their inferred ABI type distinguishes them from JSON strings.
  const negative = field ? String(field.value).startsWith("-") : String(output.type).startsWith("int");
  const rawType = negative ? "int256" : "uint256";
  const useDecimal = field ? !/^-?\d+$/.test(String(field.value)) : output.expr.includes("decimal(");
  const rawSource = useDecimal ? `decimal(${path})` : path;
  const choices = [isString ? preset("Raw", "string", path) : preset("Raw", rawType, `${rawType}(${rawSource})`)];
  for (const [power, label] of [[6, "×10⁶"], [8, "×10⁸"], [18, "×10¹⁸"]] as const) {
    const type = negative ? "int256" : power === 18 ? "uint256" : "uint128";
    choices.push(preset(label, type, `${type}(decimal(${path}) * 10**${power})`));
  }
  return choices;
}

export function suggestions(output: Output, fields: ResponseField[]) {
  return scalePresets(output, fields).filter(choice => !choice.active)
    .map(({ type, expr }) => ({ name: output.name, type, expr }));
}

export function detectTimestampField(fields: readonly ResponseField[]) {
  // Require a time-like key name and a plausible Unix millisecond value so IDs/caps never trigger false positives.
  const named = (field: ResponseField) => /(?:^|[.\[])(?:time|timestamp|ts|updated_?at|created_?at|event_?time)(?:_?ms)?$/i.test(field.path);
  const plausibleMs = (field: ResponseField) => {
    const n = Number(field.value);
    return Number.isSafeInteger(n) && n >= 1_500_000_000_000 && n <= 4_100_000_000_000;
  };
  return fields.find(field => field.output.type !== "string" && /^\d+$/.test(String(field.value)) && named(field) && plausibleMs(field));
}

export function freshnessGuards(path: string, maxAgeMs = 60_000) {
  return [`uint64(${path}) <= observedAtMs + 1000`, `observedAtMs <= uint64(${path}) + ${maxAgeMs}`];
}

export function abiTypeName(type: AbiType): string {
  if (typeof type === "string") return type;
  if ("array" in type) return `${abiTypeName(type.array)}[${type.length ?? ""}]`;
  return abiTupleSignature(type.tuple);
}

export function abiTupleSignature(outputs: readonly AbiField[]): string {
  return "tuple(" + outputs.map(({ type, name }) => `${abiTypeName(type)} ${name}`.trim()).join(", ") + ")";
}

export function shortTransform(output: Output) {
  const path = transformSource(output);
  if (!path) return output.expr || "Custom expression";
  const power = integerCast.exec(output.expr)?.[2];
  if (!power) return output.expr.startsWith("trim(") ? output.expr : path;
  return path + " × 10" + power.replace(/\d/g, digit => "⁰¹²³⁴⁵⁶⁷⁸⁹".charAt(Number(digit)));
}

export function appendFields(outputs: Output[], fields: ResponseField[]) {
  const next = [...outputs];
  for (const { output } of fields) {
    let name = output.name;
    for (let n = 2; next.some(item => item.name === name); n++) {
      name = output.name.slice(0, 64 - String(n).length) + n;
    }
    next.push({ ...output, name });
  }
  return next;
}

// Only rewrite a single path. Leave arbitrary expressions for manual editing.
export function sourcePath(output: Output) {
  const cast = integerCast.exec(output.expr);
  const path = cast?.[1] ?? cast?.[3] ?? /^(?:trim|lower|upper|parse_iso8601_ms)\(([^()]+)\)$/.exec(output.expr)?.[1] ?? output.expr;
  return /^\$(?:\.[A-Za-z_][A-Za-z_0-9]*|\[\d+\])*$/.test(path) ? path : undefined;
}

export function changeSource(output: Output, path: string): Output {
  if (!output.expr.trim()) return changeType({ ...output, expr: path }, output.type);
  const source = sourcePath(output);
  return source ? { ...output, expr: output.expr.replace(source, () => path) } : output;
}

export function changeType(output: Output, type: Output["type"]): Output {
  const path = sourcePath(output);
  const expr = path && typeof type === "string" && /^u?int\d+$/.test(type)
    ? output.expr === path ? type + "(" + path + ")" : output.expr.replace(/^u?int\d+/, type)
    : output.expr;
  return { ...output, type, expr };
}

const reference = /^(?:\$|[A-Za-z_]\w{0,63})(?:\.[A-Za-z_]\w{0,63}|\[\d+\])*$/;
const integerType = /^u?int\d+$/;
const integerLiteral = /^-?(?:0|[1-9]\d*)$/;

export function shortFieldLabel(path: string) {
  const source = /^decimal\(([^()]+)\)$/.exec(path)?.[1] ?? path;
  return reference.test(source) ? source.slice(source.lastIndexOf(".") + 1) : path;
}

export type MathOp = "none" | "+" | "-" | "*" | "/" | "avg" | "min" | "max" | "concat";
// The weather feeds store tenths of a degree.
export type ParseTransform = "raw" | "scale1" | "scale6" | "scale8" | "scale18" | "trim" | "lower" | "upper" | "iso8601" | "hex" | "hex0x";
export interface OutputCombo {
  left: string;
  op: MathOp;
  right: string;
  transform: ParseTransform;
  type: Output["type"];
}

function numericOperand(value: string) {
  // The DSL accepts integer literals only. Keep decimal and exponent tokens exact.
  return decimal.test(value) && !integerLiteral.test(value) ? JSON.stringify(value) : value;
}

function stringOperand(value: string) {
  const trimmed = value.trim();
  if (reference.test(trimmed) || /^"(?:[^"\\]|\\.)*"$/.test(trimmed)) return trimmed;
  return JSON.stringify(value);
}

export function buildOutputExpr({ left, op, right, transform, type }: OutputCombo): string {
  if (op === "concat") {
    const joined = `concat(${left}, ${stringOperand(right)})`;
    return transform === "trim" || transform === "lower" || transform === "upper" ? `${transform}(${joined})` : joined;
  }
  if (transform === "trim" || transform === "lower" || transform === "upper") return `${transform}(${left})`;
  if (transform === "iso8601") return `parse_iso8601_ms(${left})`;
  if (transform === "hex") return `hex_to_bytes(${left})`;
  if (transform === "hex0x") return `hex_to_bytes(prefix_strip(${left}, "0x"))`;
  const scaled = transform !== "raw";
  const cast = typeof type === "string" && integerType.test(type) ? type : undefined;
  if (op === "min" || op === "max") {
    const target = cast ?? "int256";
    const factor = scaled ? ` * 10**${transform.slice(5)}` : "";
    const a = `${target}(decimal(${left})${factor})`;
    const b = `${target}(decimal(${numericOperand(right)})${factor})`;
    return `${op}(${a}, ${b})`;
  }
  let expr = scaled || op !== "none" ? `decimal(${left})` : left;
  if (op !== "none") {
    const operand = `decimal(${numericOperand(right)})`;
    if (op === "avg") expr = `(${expr} + ${operand}) / 2`;
    else if (op === "+" || op === "-") expr = `(${expr} ${op} ${operand})`;
    else expr += ` ${op} ${operand}`;
  }
  if (scaled) expr += " * 10**" + transform.slice(5);
  return cast ? `${cast}(${expr})` : expr;
}

export function parseOutputCombo({ type, expr }: Output): OutputCombo | undefined {
  const source = expr.trim();
  function single(left: string, transform: ParseTransform): OutputCombo | undefined {
    if (reference.test(left)) return { left, op: "none", right: "", transform, type };
  }
  if (reference.test(source)) return single(source, "raw");
  const call = /^([a-z_0-9]+)\(([\s\S]*)\)$/.exec(source);
  if (!call) return;
  const fn = call[1];
  let body = call[2]!.trim();

  if (fn === "concat") {
    const match = /^([^,]+),\s*(.+)$/.exec(body);
    const left = match?.[1]?.trim();
    const right = match?.[2]?.trim();
    if (left && right && reference.test(left) && (reference.test(right) || /^"(?:[^"\\]|\\.)*"$/.test(right))) {
      return { left, op: "concat", right, transform: "raw", type };
    }
    return;
  }
  if (fn === "trim" || fn === "lower" || fn === "upper") {
    const inner = /^concat\(([^,]+),\s*(.+)\)$/.exec(body);
    if (inner) {
      const left = inner[1]!.trim();
      const right = inner[2]!.trim();
      if (reference.test(left) && (reference.test(right) || /^"(?:[^"\\]|\\.)*"$/.test(right))) {
        return { left, op: "concat", right, transform: fn, type };
      }
    }
    return single(body, fn);
  }
  if (fn === "parse_iso8601_ms") return single(body, "iso8601");
  if (fn === "hex_to_bytes") {
    const stripped = /^prefix_strip\(([^,]+),\s*"0x"\)$/.exec(body);
    return stripped ? single(stripped[1]!.trim(), "hex0x") : single(body, "hex");
  }
  if ((fn === "min" || fn === "max") && typeof type === "string" && integerType.test(type)) {
    const pair = new RegExp(`^${type}\\(decimal\\(([^()]+)\\)(?:\\s*\\*\\s*10\\*\\*(1|6|8|18))?\\),\\s*${type}\\(decimal\\(([^()]+)\\)(?:\\s*\\*\\s*10\\*\\*(1|6|8|18))?\\)$`).exec(body);
    if (!pair || pair[2] !== pair[4]) return;
    const left = pair[1]!.trim();
    let right = pair[3]!.trim();
    const transform = pair[2] ? scales.find(key => key === "scale" + pair[2]) : "raw";
    if (!transform || !reference.test(left)) return;
    if (/^"[^"]+"$/.test(right) && decimal.test(right.slice(1, -1))) right = right.slice(1, -1);
    else if (!reference.test(right) && !integerLiteral.test(right)) return;
    return { left, op: fn, right, transform, type };
  }
  if (typeof type !== "string" || fn !== type || !integerType.test(type)) return;
  if (reference.test(body)) return single(body, "raw");

  const scale = /\*\s*10\s*\*\*\s*(1|6|8|18)$/.exec(body);
  const transform = scale ? scales.find(key => key === "scale" + scale[1]) : "raw";
  if (!transform) return;
  if (scale) {
    body = body.slice(0, scale.index).trim();
    const exact = /^decimal\(([^()]+)\)$/.exec(body);
    if (exact) return single(exact[1]!.trim(), transform);
  }

  const average = /^\(\s*(\(.*\)\s*\/\s*2)\s*\)$/.exec(body);
  if (average) body = average[1]!;
  const sum = /^\(\s*(decimal\(.*\))\s*\)(?:\s*\/\s*(2))?$/.exec(body);
  const math = /^decimal\(([^()]+)\)\s*([+*/-])\s*decimal\(([^()]+)\)$/.exec(sum?.[1] ?? body);
  if (!math) return;
  const left = math[1]!.trim();
  const op = math[2];
  let right = math[3]!.trim();
  if (!reference.test(left) || (op !== "+" && op !== "-" && op !== "*" && op !== "/")) return;
  if (sum?.[2] && op !== "+") return;
  if (!sum && scale && (op === "+" || op === "-")) return;
  if (/^"[^"]+"$/.test(right) && decimal.test(right.slice(1, -1))) right = right.slice(1, -1);
  else if (!reference.test(right) && !integerLiteral.test(right)) return;
  return { left, op: sum?.[2] ? "avg" : op, right, transform, type };
}

const scales = ["scale1", "scale6", "scale8", "scale18"] as const;
export type GuardOp = "==" | "!=" | ">" | ">=" | "<" | "<=" | "fresh";
export type GuardRow =
  | { kind: "compare"; left: string; op: Exclude<GuardOp, "fresh">; right: string; indices: number[] }
  | { kind: "fresh"; left: string; maxAgeSeconds: number; indices: number[] }
  | { kind: "raw"; expr: string; indices: number[] };

function comparison(expr: string, index: number): GuardRow {
  const raw: GuardRow = { kind: "raw", expr, indices: [index] };
  const parts = /^([^<>=!]+)(==|!=|>=|<=|>|<)\s*(.+)$/.exec(expr.trim());
  if (!parts) return raw;
  const op = parts[2];
  if (op !== "==" && op !== "!=" && op !== ">" && op !== ">=" && op !== "<" && op !== "<=") return raw;
  const left = parts[1]!.trim();
  const right = parts[3]!;
  const value = /^decimal\(([^()]+)\)$/.exec(left)?.[1];
  if (!reference.test(value ?? left)) return raw;
  const number = /^decimal\("([^"]+)"\)$/.exec(right)?.[1];
  const literal = integerLiteral.test(right) || /^"(?:[^"\\]|\\.)*"$/.test(right);
  if (number ? !decimal.test(number) : !reference.test(right) && !literal) return raw;
  const wrap = op !== "==" && op !== "!=" && (number || integerLiteral.test(right));
  return { kind: "compare", left: wrap && value ? value : left, op, right: number ?? right, indices: [index] };
}

export function parseGuardRows(requires: readonly string[]): GuardRow[] {
  const rows = new Map<number, GuardRow>();
  const starts = new Map<string, number[]>();
  const ends = new Map<string, { index: number; ms: number }[]>();
  requires.forEach((expr, index) => {
    const start = /^uint64\(([^()]+)\)\s*<=\s*observedAtMs\s*\+\s*1000$/.exec(expr.trim());
    const end = /^observedAtMs\s*<=\s*uint64\(([^()]+)\)\s*\+\s*(\d+)$/.exec(expr.trim());
    const path = start?.[1] ?? end?.[1];
    if (!path || !reference.test(path)) return;
    if (start) {
      if (!starts.has(path)) starts.set(path, []);
      starts.get(path)!.push(index);
    } else if (end) {
      if (!ends.has(path)) ends.set(path, []);
      ends.get(path)!.push({ index, ms: Number(end[2]) });
    }
  });
  const paired = new Set<number>();
  for (const [left, indices] of starts) {
    indices.forEach((i, n) => {
      const end = ends.get(left)?.[n];
      if (!end) return;
      const j = end.index;
      rows.set(Math.min(i, j), { kind: "fresh", left, maxAgeSeconds: Math.round(end.ms / 1000), indices: [i, j] });
      paired.add(Math.max(i, j));
    });
  }
  return requires.flatMap((expr, index) => paired.has(index) ? [] : [rows.get(index) ?? comparison(expr, index)]);
}

export function buildGuardExprs(row: GuardRow): string[] {
  if (row.kind === "fresh") return freshnessGuards(row.left, Math.max(1, Math.round(row.maxAgeSeconds)) * 1000);
  if (row.kind === "raw") return [row.expr];
  const { left, op, right } = row;
  const numeric = decimal.test(right);
  const lhs = numeric && op !== "==" && op !== "!=" && reference.test(left) ? `decimal(${left})` : left;
  const rhs = numeric && !integerLiteral.test(right) ? `decimal(${numericOperand(right)})` : right;
  return [`${lhs} ${op} ${rhs}`];
}
