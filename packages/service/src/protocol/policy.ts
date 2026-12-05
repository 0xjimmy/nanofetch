import type { FeedPolicy, RequestSpec } from "../types.ts";
import { canonicalJson, parseStrictJson } from "./canonical-json.ts";

const encoder = new TextEncoder();
const maxPolicyBytes = 128 << 10;
const feedNameRE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const fieldNameRE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const fieldTypeRE = /^(?:[ui](?:8|16|32|64|128)|bool|address|utf8|bytes(?:[1-9]|[12][0-9]|3[0-2])?|list|struct)$/;
const placeholderRE = /\{[A-Za-z_][A-Za-z0-9_]*\}/;
const headerNameRE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const reservedHeaders = new Set([
  "host", "content-length", "transfer-encoding", "connection", "accept-encoding",
  "user-agent", "trailer", "upgrade", "expect",
]);

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function joinBytes(chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function sha256Bytes(...chunks: (string | Uint8Array)[]): Promise<Uint8Array<ArrayBuffer>> {
  const input = joinBytes(chunks.map((chunk) => typeof chunk === "string" ? encoder.encode(chunk) : chunk));
  return new Uint8Array(await crypto.subtle.digest("SHA-256", input));
}

export async function sha256Hex(...chunks: (string | Uint8Array)[]): Promise<string> {
  return bytesToHex(await sha256Bytes(...chunks));
}

export function computeFeedId(name: string): Promise<string> {
  return sha256Hex("nanofetch:feed-id:v1", name);
}

function object(value: unknown, label: string, keys?: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} must be a JSON object`);
  }
  if (keys && Object.keys(value).some((key) => !keys.includes(key))) {
    throw new TypeError(`Unknown field in ${label}`);
  }
  return value as Record<string, unknown>;
}

function optionalInteger(value: unknown, label: string, min: number, max = Number.MAX_SAFE_INTEGER): void {
  if (value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)) {
    throw new TypeError(`Invalid ${label}`);
  }
}

function validateExpression(value: unknown): void {
  if (typeof value !== "string" || !value.trim() || encoder.encode(value).byteLength > 4096) {
    throw new TypeError("Expression must contain 1 to 4096 bytes");
  }
  // The Go policy loader checks tokens. It evaluates the expression after fetching the response.
  const token = /[ \t\r\n]+|\$(?![A-Za-z_\u00c0-\u00ff])|[.,()[\]+*-]|==|[0-9]+|[A-Za-z_][A-Za-z0-9_]*|"(?:[^"\\\n]|\\(?:[abfnrtv"\\]|[0-3][0-7]{2}|x[0-9A-Fa-f]{2}|u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}))*"/y;
  while (token.lastIndex < value.length) {
    if (!token.exec(value)) throw new TypeError("Invalid token in policy expression");
  }
}

function validateFields(value: unknown, requireNames = true): void {
  if (!Array.isArray(value) || value.length === 0) throw new TypeError("Empty output schema");
  const names = new Set<string>();
  for (const entry of value) {
    const field = object(entry, "output field", ["name", "type", "expr", "scale", "maxLen", "items", "fields"]);
    if (field.name !== undefined && typeof field.name !== "string") throw new TypeError("Invalid output name");
    if (requireNames || field.name) {
      if (typeof field.name !== "string" || !fieldNameRE.test(field.name) || names.has(field.name)) {
        throw new TypeError("Invalid or repeated output name");
      }
      names.add(field.name);
    }
    if (typeof field.type !== "string" || !fieldTypeRE.test(field.type)) {
      throw new TypeError("Unsupported output type");
    }
    if (field.type !== "struct" || (field.expr !== undefined && field.expr !== "")) {
      validateExpression(field.expr);
    }
    optionalInteger(field.scale, "output scale", 0, 38);
    optionalInteger(field.maxLen, "output maxLen", 1);
    if (field.type === "struct" || field.fields !== undefined) validateFields(field.fields);
    if (field.type === "list" || field.items !== undefined) validateFields([field.items], false);
  }
}

function validatePolicyShape(value: unknown): asserts value is FeedPolicy {
  const policy = object(value, "policy", ["version", "name", "feedId", "description", "request", "extract", "output", "time", "limits"]);
  if (policy.version !== 1 || typeof policy.name !== "string" || !feedNameRE.test(policy.name)
    || typeof policy.feedId !== "string" || !/^[0-9a-f]{64}$/.test(policy.feedId)) {
    throw new TypeError("Invalid policy version, name, or feed ID");
  }
  if (policy.description !== undefined && typeof policy.description !== "string") {
    throw new TypeError("Invalid policy description");
  }
  validateFields(policy.output);
  if (policy.extract !== undefined) {
    for (const expr of Object.values(object(policy.extract, "extract"))) validateExpression(expr);
  }
  const time = object(policy.time, "time", [
    "mode", "sourceTimestampExpr", "sourceTimestampUnit", "maxSourceAgeMs", "maxClockSkewMs", "maxRequestDurationMs",
  ]);
  if (time.mode !== "fetch" && time.mode !== "event") throw new TypeError("Invalid time mode");
  if (time.mode === "event" || time.sourceTimestampExpr !== undefined) validateExpression(time.sourceTimestampExpr);
  if (time.sourceTimestampUnit !== undefined && time.sourceTimestampUnit !== "s" && time.sourceTimestampUnit !== "ms") {
    throw new TypeError("Invalid source timestamp unit");
  }
  optionalInteger(time.maxSourceAgeMs, "source age", 0);
  optionalInteger(time.maxClockSkewMs, "clock skew", 0);
  optionalInteger(time.maxRequestDurationMs, "request duration", 1);
  if (policy.limits !== undefined) {
    const limits = object(policy.limits, "limits", ["maxBodyBytes", "maxHeaderBytes", "timeoutMs"]);
    for (const [key, limit] of Object.entries(limits)) optionalInteger(limit, key, 1);
  }
  buildRequest(policy.request);
}

export async function validateAndHashPolicy(rawJsonOrObj: unknown): Promise<{ policy: FeedPolicy; policyHash: string }> {
  const raw = typeof rawJsonOrObj === "string" ? rawJsonOrObj : canonicalJson(rawJsonOrObj);
  if (encoder.encode(raw).byteLength > maxPolicyBytes) throw new TypeError("Policy exceeds size limit");
  const policy = parseStrictJson(raw, { integerTokensOnly: true, maxStringBytes: maxPolicyBytes });
  validatePolicyShape(policy);
  if (policy.feedId !== await computeFeedId(policy.name)) throw new TypeError("Feed ID does not match the policy name");
  return { policy, policyHash: await sha256Hex("nanofetch:policy:v1", canonicalJson(policy)) };
}

const escapedPathRE = /^[A-Za-z0-9_~!$&'()*+,;=:@/.[\]%-]*$/;
const unescapedPathRE = /^[A-Za-z0-9_~$&+,;=:@/.-]$/;

function escapePath(path: string): string {
  if (/%(?![0-9a-fA-F]{2})/.test(path)) throw new TypeError("Invalid percent escape in HTTPS path");
  if (escapedPathRE.test(path)) return path;
  // Go keeps valid raw escapes. If the raw path needs escaping, Go encodes its decoded bytes.
  const utf8 = encoder.encode(path);
  let escaped = "";
  for (let offset = 0; offset < utf8.length; offset++) {
    const char = String.fromCharCode(utf8[offset] ?? 0);
    const byte = char === "%" ? parseInt(pathBytePair(utf8, offset + 1), 16) : char.charCodeAt(0);
    if (char === "%") offset += 2;
    const decoded = String.fromCharCode(byte);
    escaped += unescapedPathRE.test(decoded) ? decoded : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return escaped;
}

function pathBytePair(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + 2));
}

function splitHttpsUrl(url: string) {
  if (!url.startsWith("https://") || /[\p{White_Space}\p{Cc}#{}\\]/u.test(url)) {
    throw new TypeError("Expected a fixed HTTPS URL");
  }
  const parts = /^https:\/\/([^/?]+)([^?]*)(\?.*)?$/us.exec(url);
  const authority = parts?.[1];
  if (!authority || authority.includes("@")) throw new TypeError("Expected a fixed HTTPS URL");
  const address = /^(\[[^\]]+\]|[^:[\]]+)(?::([0-9]*))?$/.exec(authority);
  if (!address?.[1]) throw new TypeError("Invalid HTTPS host or port");

  const port = Number(address[2] || 443);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TypeError("Invalid HTTPS port");

  let wireHost = address[1].toLowerCase();
  if (wireHost.startsWith("[")) {
    if (wireHost.includes("%")) throw new TypeError("Invalid HTTPS hostname");
    new URL(`https://${wireHost}`);
  } else {
    if (/%(?:[0-7][0-9a-f])/i.test(wireHost)) throw new TypeError("Invalid HTTPS hostname escape");
    wireHost = decodeURIComponent(wireHost).toLowerCase();
    if (/[^\x00-\x7f]/.test(wireHost)) wireHost = new URL(`https://${wireHost}`).hostname;
    if (!/^[a-z0-9._~!$&'()*+,;=-]+$/.test(wireHost)) throw new TypeError("Invalid HTTPS hostname");
  }
  return {
    host: wireHost.startsWith("[") ? wireHost.slice(1, -1) : wireHost,
    authority: port === 443 ? wireHost : `${wireHost}:${port}`,
    port,
    target: (escapePath(parts?.[2] ?? "") || "/") + (parts?.[3] ?? ""),
  };
}

function buildRequest(request: unknown): { host: string; port: number; wireBytes: Uint8Array<ArrayBuffer> } {
  const spec = object(request, "request", ["method", "url", "headers", "body", "tlsGroup"]);
  if (spec.method !== "GET" && spec.method !== "POST") throw new TypeError("Unsupported HTTP method");
  if (spec.tlsGroup !== undefined && spec.tlsGroup !== "X25519MLKEM768") {
    throw new TypeError("Unsupported required TLS group");
  }
  if (typeof spec.url !== "string" || !spec.url.isWellFormed()) throw new TypeError("Invalid HTTPS URL");
  const { host, port, target, authority } = splitHttpsUrl(spec.url);

  const body = spec.body === undefined ? undefined : canonicalJson(spec.body);
  if (body !== undefined) {
    if (placeholderRE.test(body)) throw new TypeError("Invalid fixed JSON body");
    parseStrictJson(body, { integerTokensOnly: true, maxStringBytes: 65536 });
  }

  const headers = new Map<string, string[]>([["Accept-Encoding", ["identity"]]]);
  if (spec.headers !== undefined) {
    for (const [name, value] of Object.entries(object(spec.headers, "HTTP headers"))) {
      const lower = name.toLowerCase();
      if (reservedHeaders.has(lower)) throw new TypeError(`Reserved HTTP header ${name}`);
      const key = lower.replace(/(^|-)[a-z]/g, (part) => part.toUpperCase());
      if (!headerNameRE.test(name) || headers.has(key)) throw new TypeError("Invalid or duplicate HTTP header name");
      const entries: unknown[] = Array.isArray(value) ? value : [value];
      const values = entries.map((item) => {
        if (typeof item !== "string" || !item.isWellFormed() || /[\x00-\x1f\x7f]/.test(item) || placeholderRE.test(item)) {
          throw new TypeError(`Invalid fixed HTTP header value for ${name}`);
        }
        return item.replace(/^ +| +$/g, "");
      });
      headers.set(key, values);
    }
  }

  const prefix = [`${spec.method} ${target} HTTP/1.1`, `Host: ${authority}`, "User-Agent: NanoFetch/2", "Connection: close"];
  const bodyBytes = body === undefined ? new Uint8Array() : encoder.encode(body);
  if (body !== undefined || spec.method === "POST") prefix.push(`Content-Length: ${bodyBytes.byteLength}`);
  for (const name of [...headers.keys()].sort()) {
    for (const value of headers.get(name) ?? []) prefix.push(`${name}: ${value}`);
  }
  prefix.push("", "");
  return { host, port, wireBytes: joinBytes([encoder.encode(prefix.join("\r\n")), bodyBytes]) };
}

export async function resolveRequestAndHash(policy: { request: RequestSpec }) {
  const request = buildRequest(policy.request);
  return { ...request, requestHash: await sha256Hex("nanofetch:request:v2", request.wireBytes) };
}
