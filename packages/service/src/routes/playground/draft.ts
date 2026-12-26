import {
  evaluatePolicy, parsePolicy, parseResponse as parseExactResponse, PolicyError, ResponseNumber, serializeRequest,
  type Policy, type TrackedFeed,
} from "@nanofetch/sdk";
import type { browserClient } from "@/layout";
import { previewSources } from "../../catalog";

export type Template =
  | { kind: "feed"; feed: TrackedFeed; policy: Policy }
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

export function parseResponse(text: string) {
  return responseFields(parseExactResponse(text));
}

export type Output = Policy["program"]["outputs"][number];
export type ResponseField = { path: string; value: string | number | boolean; output: Output };

export function responseFields(data: unknown) {
  const fields: ResponseField[] = [];
  function visit(value: unknown, path: string, name: string, depth: number) {
    if (depth > 32 || fields.length >= 150) return;
    if (Array.isArray(value)) {
      value.forEach((child, index) => visit(child, path + "[" + index + "]", name, depth + 1));
    } else if (value instanceof ResponseNumber) {
      const source = value.source;
      if (/^-?(?:0|[1-9]\d*)$/.test(source)) {
        const type = source.startsWith("-") ? "int256" : "uint256";
        fields.push({ path, value: source, output: { name, type, expr: type + "(" + path + ")" } });
      } else {
        fields.push({ path, value: source, output: { name, type: "int256", expr: "int256(decimal(" + path + ") * 10**8)" } });
      }
    } else if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        if (/^[A-Za-z_][A-Za-z_0-9]{0,63}$/.test(key)) visit(child, path + "." + key, key, depth + 1);
      }
    } else if (typeof value === "number" && Number.isSafeInteger(value)) {
      const type = value < 0 ? "int256" : "uint256";
      fields.push({ path, value, output: { name, type, expr: type + "(" + path + ")" } });
    } else if (typeof value === "number" && Number.isFinite(value) && Math.abs(value) < Number.MAX_SAFE_INTEGER) {
      fields.push({ path, value, output: { name, type: "int256", expr: "int256(decimal(" + path + ") * 10**8)" } });
    } else if (typeof value === "string" || typeof value === "boolean") {
      fields.push({ path, value, output: { name, type: typeof value === "string" ? "string" : "bool", expr: path } });
    }
  }
  visit(data, "$", "value", 0);
  return fields;
}

export function maximumAge(value: string, unit: string) {
  const factor = { ms: 1, s: 1000, min: 60000, h: 3600000 }[unit];
  const ms = Number(value) * (factor ?? 0);
  return Number.isSafeInteger(ms) && ms > 0 && ms < Date.now() ? ms : undefined;
}

// Recognize editable casts without rewriting arbitrary expressions.
const integerCast = /^(u?int\d+)\((?:decimal\(([^)]+)\)\s*\*\s*10\*\*(\d+)|([^()]+))\)$/;

export function evaluateDraft(policy: Policy, text: string, observedAtMs: number) {
  try {
    return { kind: "success", ...evaluatePolicy(policy, text, observedAtMs) } as const;
  } catch (error) {
    const path = error instanceof PolicyError ? error.path : "";
    const index = /outputs\[(\d+)\]/.exec(path)?.[1];
    return {
      kind: "error", message: error instanceof Error ? error.message : "Cannot evaluate the sample.",
      index: index === undefined ? undefined : Number(index),
    } as const;
  }
}

export function formatValue(value: unknown) {
  return typeof value === "bigint" ? String(value)
    : JSON.stringify(value, (_, item) => typeof item === "bigint" ? String(item) : item);
}

export function suggestions(output: Output, fields: ResponseField[]) {
  const source = sourcePath(output);
  const field = fields.find(item => item.path === source);
  if (!field) return [];
  const { path, value } = field;
  const choices = [field.output];
  if (typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value)) {
    const type = value.startsWith("-") ? "int256" : "uint128";
    choices.push({ name: output.name, type, expr: type + "(decimal(" + path + ") * 10**8)" });
  } else if (typeof value === "string") {
    choices.push({ name: output.name, type: "string", expr: "trim(" + path + ")" });
  }
  return choices.filter(choice => choice.expr !== output.expr || choice.type !== output.type);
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
  const path = cast?.[2] ?? cast?.[4] ?? output.expr;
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
