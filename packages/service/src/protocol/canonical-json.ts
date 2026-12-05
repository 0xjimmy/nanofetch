const whitespace = /[\t\n\r ]*/y;
const numberToken = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const hexQuad = /^[0-9a-fA-F]{4}$/;
const encoder = new TextEncoder();

function checkUnicode(value: string): void {
  if (!value.isWellFormed()) throw new SyntaxError("Unpaired Unicode surrogate");
}

interface ParseOptions {
  integerTokensOnly?: boolean;
  maxStringBytes?: number;
}

export function parseStrictJson(raw: string, options: ParseOptions = {}): unknown {
  checkUnicode(raw);
  let offset = 0;
  let tokens = 0;

  function fail(message: string): never {
    throw new SyntaxError(`${message} at offset ${offset}`);
  }

  function skipSpace(): void {
    whitespace.lastIndex = offset;
    whitespace.exec(raw);
    offset = whitespace.lastIndex;
  }

  function countToken(): void {
    if (++tokens > 262144) fail("JSON token limit exceeded");
  }

  function readString(maxBytes?: number): string {
    const start = offset++;
    let escaped = false;
    while (offset < raw.length) {
      const char = raw.charCodeAt(offset++);
      if (char === 34) {
        const value: string = escaped ? JSON.parse(raw.slice(start, offset)) : raw.slice(start + 1, offset - 1);
        checkUnicode(value);
        if (maxBytes !== undefined && (value.length > maxBytes || encoder.encode(value).length > maxBytes)) {
          fail("JSON string is too long");
        }
        return value;
      }
      if (char < 32) fail("Invalid JSON string control character");
      if (char !== 92) continue;
      escaped = true;
      const escape = raw[offset++];
      if (escape === "u") {
        if (!hexQuad.test(raw.slice(offset, offset + 4))) fail("Invalid Unicode escape");
        offset += 4;
      } else if (escape === undefined || !'"\\/bfnrt'.includes(escape)) {
        fail("Invalid JSON escape");
      }
    }
    return fail("Unclosed JSON string");
  }

  function readValue(depth: number): unknown {
    if (depth > 32) fail("JSON nesting limit exceeded");
    countToken();
    skipSpace();
    switch (raw[offset]) {
      case '"':
        return readString(options.maxStringBytes);
      case "{": {
        const object: Record<string, unknown> = {};
        const keys = new Set<string>();
        offset++;
        skipSpace();
        if (raw[offset] === "}") {
          offset++;
          return object;
        }
        for (;;) {
          if (raw[offset] !== '"') fail("Expected JSON object key");
          countToken();
          const key = readString(256);
          if (keys.has(key)) fail(`Duplicate JSON key ${JSON.stringify(key)}`);
          keys.add(key);
          skipSpace();
          if (raw[offset++] !== ":") fail("Expected colon after JSON object key");
          const value = readValue(depth + 1);
          // Assignment to __proto__ would change the prototype instead of storing the key.
          if (key === "__proto__") {
            Object.defineProperty(object, key, { value, enumerable: true, writable: true, configurable: true });
          } else {
            object[key] = value;
          }
          skipSpace();
          const end = raw[offset++];
          if (end === "}") return object;
          if (end !== ",") fail("Expected comma or closing brace");
          skipSpace();
        }
      }
      case "[": {
        const array: unknown[] = [];
        offset++;
        skipSpace();
        if (raw[offset] === "]") {
          offset++;
          return array;
        }
        for (;;) {
          if (array.length >= 16384) fail("JSON array length limit exceeded");
          array.push(readValue(depth + 1));
          skipSpace();
          const end = raw[offset++];
          if (end === "]") return array;
          if (end !== ",") fail("Expected comma or closing bracket");
        }
      }
      case "t":
        if (!raw.startsWith("true", offset)) fail("Invalid JSON literal");
        offset += 4;
        return true;
      case "f":
        if (!raw.startsWith("false", offset)) fail("Invalid JSON literal");
        offset += 5;
        return false;
      case "n":
        if (!raw.startsWith("null", offset)) fail("Invalid JSON literal");
        offset += 4;
        return null;
      default: {
        numberToken.lastIndex = offset;
        const token = numberToken.exec(raw)?.[0];
        if (token === undefined) return fail("Expected JSON value");
        const integerToken = !/[.eE]/.test(token);
        const value = Number(token);
        if (!Number.isFinite(value) || (integerToken && !Number.isSafeInteger(value))) {
          fail("JSON number is out of range");
        }
        if (options.integerTokensOnly && !integerToken) fail("Expected a safe JSON integer without a fraction or exponent");
        offset = numberToken.lastIndex;
        return value;
      }
    }
  }

  const value = readValue(1);
  skipSpace();
  if (offset !== raw.length) fail("Trailing JSON data");
  return value;
}

export function canonicalJson(value: unknown): string {
  const ancestors = new Set<object>();

  function quote(value: string): string {
    checkUnicode(value);
    return JSON.stringify(value);
  }

  function serialize(value: unknown): string {
    if (value === null) return "null";
    if (typeof value === "boolean") return value ? "true" : "false";
    if (typeof value === "string") return quote(value);
    if (typeof value === "number") {
      if (!Number.isSafeInteger(value)) throw new TypeError("Expected a safe JSON integer");
      return String(value);
    }
    if (typeof value !== "object") throw new TypeError("Unsupported JSON value");
    if (ancestors.has(value)) throw new TypeError("Circular JSON value");
    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        const items: string[] = [];
        for (let index = 0; index < value.length; index++) {
          items.push(serialize(Object.hasOwn(value, index) ? value[index] : undefined));
        }
        return `[${items.join(",")}]`;
      }
      if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
        throw new TypeError("Expected a plain JSON object");
      }
      const entries = Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
      return `{${entries.map(([key, item]) => `${quote(key)}:${serialize(item)}`).join(",")}}`;
    } finally {
      ancestors.delete(value);
    }
  }

  return serialize(value);
}
