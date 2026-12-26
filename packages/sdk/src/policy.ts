import type { Policy, SolType } from "./index.ts";
import { canonicalJson, checkSize, parseDocument, PolicyError, text, utf8 } from "./policy-json.ts";

export { canonicalJson, PolicyError };
export type PolicyV1 = Policy;

function record(value: unknown, path: string, required?: string[], optional: string[] = []) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
    throw new PolicyError(path, "Expected an object.");
  }
  if (required) {
    for (const key of Object.keys(value)) {
      if (!required.includes(key) && !optional.includes(key)) throw new PolicyError(path + "." + key, "Unknown field.");
    }
    for (const key of required) {
      if (!Object.hasOwn(value, key)) throw new PolicyError(path + "." + key, "Missing field.");
    }
  }
  return value as Record<string, unknown>;
}

function list(value: unknown, path: string, allowEmpty = false): unknown[] {
  if (!Array.isArray(value) || (!allowEmpty && !value.length) || Object.keys(value).length !== value.length) {
    throw new PolicyError(path, allowEmpty ? "Expected an array." : "Expected a nonempty array.");
  }
  for (let i = 0; i < value.length; i++) {
    if (!Object.hasOwn(value, i)) throw new PolicyError(path, "Expected a dense array.");
  }
  return value;
}

function positive(value: unknown, path: string, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new PolicyError(path, `Use an integer from 1 to ${max}.`);
  }
  return value;
}

function identifier(value: unknown, path: string) {
  if (typeof value !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(value)) {
    throw new PolicyError(path, "Use an ASCII identifier of at most 64 characters.");
  }
  return value;
}

function namedFields<T>(value: unknown, path: string, keys: string[], parse: (field: Record<string, unknown>, path: string) => T) {
  const names = new Set<string>();
  return list(value, path).map((item, i) => {
    const at = `${path}[${i}]`;
    const field = record(item, at, ["name", ...keys]);
    const name = identifier(field.name, at + ".name");
    if (names.has(name)) throw new PolicyError(at + ".name", "Duplicate name.");
    names.add(name);
    return { name, ...parse(field, at) };
  });
}

function solType(value: unknown, path: string, depth: number): SolType {
  if (typeof value === "string") {
    if (value === "bool" || value === "address" || value === "bytes32" || value === "bytes" || value === "string") return value;
    const match = /^(u?int)([1-9][0-9]{0,2})$/.exec(value);
    const width = Number(match?.[2]);
    if (width <= 256 && width % 8 === 0) return match?.[1] === "uint" ? `uint${width}` : `int${width}`;
    throw new PolicyError(path, "Expected a Solidity type with an explicit valid width.");
  }
  const type = record(value, path);
  if (Object.hasOwn(type, "array")) {
    if (depth + 1 > 32) throw new PolicyError(path, "Array type exceeds JSON depth 32.");
    record(type, path, ["array"], ["length"]);
    const array = solType(type.array, path + ".array", depth + 1);
    return Object.hasOwn(type, "length") ? { array, length: positive(type.length, path + ".length") } : { array };
  }
  if (depth + 3 > 32) throw new PolicyError(path, "Tuple type exceeds JSON depth 32.");
  record(type, path, ["tuple"]);
  return { tuple: namedFields(type.tuple, path + ".tuple", ["type"], (field, at) => ({
    type: solType(field.type, at + ".type", depth + 3),
  })) };
}

export function parseFeedSchema(value: unknown) {
  return namedFields(value, "feed.schema", ["solType"], (field, at) => ({
    solType: solType(field.solType, at + ".solType", 2),
  }));
}

function literal(value: unknown, path: string) {
  const result = text(value, path);
  if (/\$\{|\{\{/.test(result)) throw new PolicyError(path, "Resolve templates before submission.");
  return result;
}

function expression(value: unknown, path: string, guard = false) {
  const expr = literal(value, path);
  if (!expr.trim()) throw new PolicyError(path, "Enter an expression.");
  // Ignore quoted strings and field selections. The evaluator checks the full grammar.
  const code = expr.replace(/"(?:[^"\\]|\\.)*"/g, '""');
  const closing: string[] = [];
  for (const char of code) {
    if (char === "(" || char === "[") {
      if (closing.length === 32) throw new PolicyError(path, "Expression nesting exceeds 32.");
      closing.push(char === "(" ? ")" : "]");
    } else if ((char === ")" || char === "]") && closing.pop() !== char) {
      throw new PolicyError(path, "Mismatched expression delimiter.");
    }
  }
  if (closing.length) throw new PolicyError(path, "Missing expression delimiter.");
  if ((!guard && /(?<![.\w])observedAtMs\b/.test(code.replace(/\.\s+/g, "."))) ||
      /\bobservedAtMs\s*(?:=>|,\s*\w+\s*\)\s*=>|\)\s*=>)/.test(code)) {
    throw new PolicyError(path, "Only guards can read the built-in observedAtMs.");
  }
  return expr;
}

function program(value: unknown): Policy["program"] {
  const path = "policy.program";
  const obj = record(value, path, ["dslVersion", "bindings", "requires", "outputs"]);
  if (obj.dslVersion !== 1) throw new PolicyError(path + ".dslVersion", "Expected version 1.");
  const bindings = Object.entries(record(obj.bindings, path + ".bindings")).map(([name, expr]) => {
    const at = path + ".bindings." + name;
    identifier(name, at);
    if (["true", "false", "observedAtMs"].includes(name)) throw new PolicyError(at, "Reserved binding name.");
    return [name, expression(expr, at)];
  });
  return {
    dslVersion: 1,
    bindings: Object.fromEntries(bindings),
    requires: list(obj.requires, path + ".requires", true).map((expr, i) => expression(expr, `${path}.requires[${i}]`, true)),
    outputs: namedFields(obj.outputs, path + ".outputs", ["solType", "expr"], (field, at) => ({
      solType: solType(field.solType, at + ".solType", 4),
      expr: expression(field.expr, at + ".expr"),
    })),
  };
}

const transportPath = "policy.transport";
const forbiddenHeaders = new Set([
  "host", "accept-encoding", "connection", "content-type", "content-length", "transfer-encoding",
  "te", "trailer", "keep-alive", "upgrade", "expect", "authorization", "www-authenticate",
  "authentication-info", "cookie", "cookie2", "set-cookie", "set-cookie2", "forwarded", "via",
]);

function parseHeaders(value: unknown) {
  const path = transportPath + ".headers";
  let previous = "";
  return list(value, path).map((item, i) => {
    const at = `${path}[${i}]`;
    const header = record(item, at, ["k", "v"]);
    const k = text(header.k, at + ".k");
    const v = literal(header.v, at + ".v");
    if (!/^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(k) || forbiddenHeaders.has(k) ||
        /^(proxy-|x-forwarded-)|(?:^|[-_])(?:authorization|api[-_]?key|token|secret|password|cookie)(?:$|[-_])/.test(k)) {
      throw new PolicyError(at + ".k", "Use a lower-case public header name without credentials or framing fields.");
    }
    if (k <= previous) throw new PolicyError(at + ".k", "Use unique names in increasing ASCII order.");
    if (!/^[ -~]+$/.test(v) || v.trim() !== v) throw new PolicyError(at + ".v", "Use printable ASCII without outer spaces.");
    previous = k;
    return { k, v };
  });
}

function target(url: string) {
  const parsed = URL.parse(url);
  if (/[{}]/.test(url) || !parsed || parsed.protocol !== "https:" || parsed.href !== url || !url.startsWith("https://" + parsed.hostname + "/") ||
      parsed.hostname.length > 253 || !parsed.hostname.includes(".") || /^[\d.]+$/.test(parsed.hostname) ||
      parsed.hostname.split(".").some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      /[^\x21-\x7e]|[#\\]|%(?![\da-fA-F]{2})/.test(url)) {
    throw new PolicyError(transportPath + ".url", "Use an exact HTTPS URL with a lower-case DNS name and an absolute path.");
  }
  // URL.search drops a trailing question mark. Slice the validated input instead.
  return { host: parsed.hostname, path: url.slice(parsed.origin.length) };
}

function request(value: unknown, duration: number) {
  const t = record(value, transportPath, ["method", "url", "pqHybridTls", "maxHeaderBytes", "maxBodyBytes", "timeoutMs"], ["headers", "body"]);
  const { method, pqHybridTls } = t;
  if (method !== "GET" && method !== "POST") throw new PolicyError(transportPath + ".method", "Use GET or POST.");
  if (typeof pqHybridTls !== "boolean") throw new PolicyError(transportPath + ".pqHybridTls", "Use a Boolean.");
  const url = literal(t.url, transportPath + ".url");
  const { host, path } = target(url);
  const transport: Policy["transport"] = {
    method, url, pqHybridTls,
    maxHeaderBytes: positive(t.maxHeaderBytes, transportPath + ".maxHeaderBytes", 16_384),
    maxBodyBytes: positive(t.maxBodyBytes, transportPath + ".maxBodyBytes", 1_048_576),
    timeoutMs: positive(t.timeoutMs, transportPath + ".timeoutMs", duration),
  };
  const lines = [`${method} ${path} HTTP/1.1`, "Host: " + host, "Accept-Encoding: identity", "Connection: close"];
  if (Object.hasOwn(t, "headers")) {
    transport.headers = parseHeaders(t.headers);
    for (const { k, v } of transport.headers) lines.push(k + ": " + v);
  }
  const bodyPath = transportPath + ".body";
  if (method === "POST") {
    if (!Object.hasOwn(t, "body")) throw new PolicyError(bodyPath, "Missing field.");
    const body = literal(t.body, bodyPath);
    if (body !== canonicalJson(parseDocument(body, bodyPath))) throw new PolicyError(bodyPath, "Use canonical JSON.");
    transport.body = body;
    lines.push("Content-Type: application/json", "Content-Length: " + utf8.encode(body).length);
  } else if (Object.hasOwn(t, "body")) {
    throw new PolicyError(bodyPath, "Omit the body for GET.");
  }
  const head = lines.join("\r\n") + "\r\n\r\n";
  if (head.length > 16_384) throw new PolicyError(transportPath, "Request headers and framing exceed 16,384 bytes.");
  return { transport, head };
}

export function serializeRequest(transport: Policy["transport"]) {
  const { transport: valid, head } = request(transport, 30_000);
  return utf8.encode(head + (valid.body ?? ""));
}

function validate(value: unknown) {
  const obj = record(value, "policy", ["version", "transport", "program", "time"]);
  if (obj.version !== 1) throw new PolicyError("policy.version", "Expected version 1.");
  const time = record(obj.time, "policy.time", ["maxRequestDurationMs"]);
  const maxRequestDurationMs = positive(time.maxRequestDurationMs, "policy.time.maxRequestDurationMs", 30_000);
  const { transport } = request(obj.transport, maxRequestDurationMs);
  const policy: Policy = { version: 1, transport, program: program(obj.program), time: { maxRequestDurationMs } };
  const canonical = canonicalJson(policy);
  checkSize(utf8.encode(canonical).length, "policy");
  return { policy, canonical };
}

/** Pass original text or bytes to check duplicate keys and numeric syntax. */
export function parsePolicy(input: unknown): Policy {
  return validate(typeof input === "string" || input instanceof Uint8Array ? parseDocument(input, "policy") : input).policy;
}

async function sha256(bytes: Uint8Array<ArrayBuffer>) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return "0x" + Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function hashPolicy(policy: Policy): Promise<string> {
  return sha256(utf8.encode("nanofetch:policy:v1" + validate(policy).canonical));
}

export async function hashRequest(transport: Policy["transport"]) {
  return sha256(serializeRequest(transport));
}
