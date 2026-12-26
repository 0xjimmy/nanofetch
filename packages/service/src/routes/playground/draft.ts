import { canonicalJson, parsePolicy, type Policy, type TrackedFeed } from "@nanofetch/sdk";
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

export function approvedRequest({ method, url, body, headers }: Policy["transport"]) {
  return previewSources.find(({ policy: { transport } }) => transport.method === method &&
    transport.url === url && transport.body === body && canonicalJson(transport.headers ?? []) === canonicalJson(headers ?? []));
}

export function validateDraft(draft: Policy) {
  const { url, body, headers } = draft.transport;
  const endpoint = URL.parse(url);
  if (!endpoint || endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.port ||
      !endpoint.hostname.includes(".") || /^[0-9.]+$/.test(endpoint.hostname) || endpoint.hostname.endsWith(".localhost") ||
      endpoint.href !== url || url.includes("#") || /%(?![0-9a-f]{2})/i.test(url)) {
    return "Enter a public HTTPS URL with a path and no credentials, port or fragment.";
  }
  if (!draft.program.outputs.length) return "Select a response field or add an output.";
  if (draft.program.outputs.some(output => !output.expr.trim())) return "Enter an expression for each output.";
  if (headers?.some(({ k, v }, index) => !/^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(k) ||
      /^(?:authorization|cookie|connection|host|content-length|content-type|accept-encoding|transfer-encoding|x-api-key|proxy-.*)$/.test(k) ||
      k <= (headers[index - 1]?.k ?? "") || !/^[ -~]+$/.test(v) || v.trim() !== v)) {
    return "Use sorted, lower-case public headers without credentials or HTTP framing fields.";
  }
  if (body !== undefined) {
    try {
      const parsed = JSON.parse(body, (_, value) => {
        if (value === null || (typeof value === "number" && (!Number.isSafeInteger(value) || value < 0))) throw new Error();
        return value;
      });
      if (canonicalJson(parsed) !== body) return "Use compact JSON with sorted keys for the POST body.";
    } catch { return "Enter a valid JSON body with safe integers."; }
  }
  try {
    parsePolicy(draft);
    if (new TextEncoder().encode(canonicalJson(draft)).length > 65536) return "The policy exceeds 65,536 bytes.";
  } catch (error) {
    return error instanceof Error ? error.message : "Check the policy fields.";
  }
}

function parseDocument(text: string, policy: boolean): unknown {
  const parsed: unknown = JSON.parse(text);
  // JSON.parse discards earlier values for repeated keys, including escaped names.
  const stack: Set<string>[] = [];
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]|-?\d[\d.eE+-]*/g)) {
    if (token === "{") stack.push(new Set());
    else if (token === "}") stack.pop();
    else if (token.endsWith(":")) {
      const key: string = JSON.parse(token.slice(0, -1));
      const keys = stack.at(-1);
      if (keys?.has(key)) throw new Error("Duplicate field.");
      keys?.add(key);
    } else if (policy && !token.startsWith('"') && /[.eE+-]/.test(token)) throw new Error("Use unsigned integers.");
  }
  return parsed;
}

export function parseDraft(text: string) {
  return parsePolicy(parseDocument(text, true));
}

export function parseResponse(text: string) {
  return responseFields(parseDocument(text, false));
}

export type Output = Policy["program"]["outputs"][number];
export type ResponseField = { path: string; value: string | number | boolean; output: Output };

export function responseFields(data: unknown) {
  const fields: ResponseField[] = [];
  function visit(value: unknown, path: string, name: string, depth: number) {
    if (depth > 32 || fields.length >= 150) return;
    if (Array.isArray(value)) {
      value.forEach((child, index) => visit(child, path + "[" + index + "]", name, depth + 1));
    } else if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        if (/^[A-Za-z_][A-Za-z_0-9]{0,63}$/.test(key)) visit(child, path + "." + key, key, depth + 1);
      }
    } else if (typeof value === "number" && Number.isSafeInteger(value)) {
      const solType = value < 0 ? "int256" : "uint256";
      fields.push({ path, value, output: { name, solType, expr: solType + "(" + path + ")" } });
    } else if (typeof value === "number" && Number.isFinite(value) && Math.abs(value) < Number.MAX_SAFE_INTEGER) {
      fields.push({ path, value, output: { name, solType: "int256", expr: "int256(decimal(" + path + ") * 10**8)" } });
    } else if (typeof value === "string" || typeof value === "boolean") {
      fields.push({ path, value, output: { name, solType: typeof value === "string" ? "string" : "bool", expr: path } });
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

// Preview only direct paths and integer casts. Do not evaluate arbitrary expressions or guards.
const integerCast = /^(u?int\d+)\((?:decimal\(([^)]+)\)\s*\*\s*10\*\*(\d+)|([^()]+))\)$/;

export function sourceField(output: Output, fields: ResponseField[]) {
  const path = sourcePath(output);
  return fields.find(field => field.path === path);
}

export function previewOutput(output: Output, fields: ResponseField[]) {
  const direct = fields.find(field => field.path === output.expr);
  if (direct) {
    if (output.solType === "string" && typeof direct.value === "string") return JSON.stringify(direct.value);
    if (output.solType === "bool" && typeof direct.value === "boolean") return String(direct.value);
    return;
  }
  const cast = integerCast.exec(output.expr);
  if (!cast || cast[1] !== output.solType) return;
  const value = sourceField(output, fields)?.value;
  if (value === undefined || typeof value === "boolean" || (!cast[2] && !Number.isSafeInteger(value))) return;
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(String(value));
  const scale = Number(cast[3] ?? 0);
  if (!match || scale > 77 || match[2]!.length > 78) return;
  const fraction = (match[3] ?? "").slice(0, scale).padEnd(scale, "0");
  const integer = BigInt(match[1]! + match[2]! + fraction);
  const signed = cast[1].startsWith("int");
  if (!signed && match[1] && /[1-9]/.test(match[2]! + (match[3] ?? ""))) return;
  const bits = Number(cast[1].replace(/^u?int/, ""));
  if (!Number.isInteger(bits) || bits < 8 || bits > 256 || bits % 8) return;
  const limit = 1n << BigInt(bits - Number(signed));
  if (integer >= limit || integer < (signed ? -limit : 0n)) return;
  return String(integer);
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
  const source = sourcePath(output);
  return source ? { ...output, expr: output.expr.replace(source, () => path) } : output;
}

export function changeType(output: Output, solType: Output["solType"]): Output {
  const path = sourcePath(output);
  const expr = path && typeof solType === "string" && /^u?int\d+$/.test(solType)
    ? integerCast.test(output.expr) ? output.expr.replace(/^u?int\d+/, solType) : solType + "(" + path + ")"
    : output.expr;
  return { ...output, solType, expr };
}
