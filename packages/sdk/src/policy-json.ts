export const maxPolicyBytes = 65_536;
export const utf8 = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export class PolicyError extends Error {
  readonly path: string;
  readonly reason: string;
  readonly offset: number | undefined;

  constructor(path: string, reason: string, offset?: number) {
    super(`Invalid ${path}. ${reason}`);
    this.name = "PolicyError";
    this.path = path;
    this.reason = reason;
    this.offset = offset;
  }
}

export function checkSize(size: number, path: string) {
  if (size > maxPolicyBytes) throw new PolicyError(path, "Use at most 65,536 UTF-8 bytes.");
}

export function text(value: unknown, path: string): string {
  if (typeof value !== "string" || /[\uD800-\uDFFF]/u.test(value)) {
    throw new PolicyError(path, "Use a Unicode string without unpaired surrogates.");
  }
  return value;
}

// Sort UTF-16 keys directly. JSON.stringify on a sorted object reorders integer keys.
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(item => item === undefined ? "null" : canonicalJson(item)).join(",") + "]";
  if (value && typeof value === "object") {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return "{" + entries.map(([key, item]) => JSON.stringify(key) + ":" + canonicalJson(item)).join(",") + "}";
  }
  return JSON.stringify(value);
}

export class ResponseNumber {
  readonly source: string;
  constructor(source: string) { this.source = source; }
}

/** Keep exact number tokens for the DSL, including exponent notation. */
export function parseResponse(source: string, limit = 1_048_576): unknown {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_048_576) throw new PolicyError("response", "Invalid body limit.");
  if (source.length > limit || utf8.encode(source).length > limit) {
    throw new PolicyError("response", "Response exceeds maxBodyBytes.");
  }
  return readJson(source, "response", "exact");
}

// Decode each string separately so we can compare keys before creating the object.
export function parseDocument(input: string | Uint8Array, root: string): unknown {
  checkSize(input.length, root);
  let source: string;
  if (typeof input === "string") {
    source = input;
    checkSize(utf8.encode(source).length, root);
  } else {
    try {
      source = utf8Decoder.decode(input);
    } catch {
      throw new PolicyError(root, "Use valid UTF-8.");
    }
  }

  return readJson(source, root, "policy");
}

/** Read JSON for API responses and previews. Reject duplicate keys at every depth. */
export function parseStrictJson(input: string | Uint8Array): unknown {
  return readJson(typeof input === "string" ? input : utf8Decoder.decode(input), "JSON", "native");
}

function readJson(source: string, root: string, mode: "policy" | "exact" | "native"): unknown {
  let pos = 0;
  const token = /"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"|true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|[{}[\],:]/y;
  function next(path: string): string {
    while (pos < source.length && /[ \r\n\t]/.test(source.charAt(pos))) pos++;
    token.lastIndex = pos;
    const match = token.exec(source);
    if (!match) throw new PolicyError(path, "Expected JSON.", pos);
    pos = token.lastIndex;
    return match[0];
  }

  function read(path: string, depth: number, first = next(path)): unknown {
    if (first === "{" || first === "[") {
      if (depth >= 32) throw new PolicyError(path, "Use at most 32 nested objects and arrays.");
      const array: unknown[] = [];
      const fields = new Map<string, unknown>();
      const end = first === "{" ? "}" : "]";
      let part = next(path);
      if (part !== end) {
        while (true) {
          if (first === "{") {
            if (!part.startsWith('"')) throw new PolicyError(path, "Expected a field name.", pos);
            const key = text(JSON.parse(part), path);
            const child = path + "." + key;
            if (fields.has(key)) throw new PolicyError(child, "Duplicate field.", pos);
            if (next(child) !== ":") throw new PolicyError(child, "Expected a colon.", pos);
            fields.set(key, read(child, depth + 1));
          } else {
            array.push(read(`${path}[${array.length}]`, depth + 1, part));
          }
          const separator = next(path);
          if (separator === end) break;
          if (separator !== ",") throw new PolicyError(path, "Expected a comma.", pos);
          part = next(path);
        }
      }
      return first === "{" ? Object.fromEntries(fields) : array;
    }
    if (first.startsWith('"')) return text(JSON.parse(first), path);
    if (first === "true" || first === "false") return first === "true";
    if (mode !== "policy" && first === "null") return null;
    if (mode !== "policy" && /^-?\d/.test(first)) {
      if (mode === "exact") return new ResponseNumber(first);
      const number = Number(first);
      if (!Number.isFinite(number) || (Number.isInteger(number) && !Number.isSafeInteger(number))) {
        throw new PolicyError(path, "Number exceeds the safe range.", pos);
      }
      return number;
    }
    if (!/^\d/.test(first)) throw new PolicyError(path, "Expected a JSON value.", pos);
    const number = Number(first);
    if (!/^\d+$/.test(first) || !Number.isSafeInteger(number) || /[\d.eE]/.test(source.charAt(pos))) {
      throw new PolicyError(path, "Use a safe nonnegative integer without fractions or exponents.", pos);
    }
    return number;
  }

  const value = read(root, 0);
  if (/[^ \r\n\t]/.test(source.slice(pos))) throw new PolicyError(root, "Remove trailing input.", pos);
  return value;
}
