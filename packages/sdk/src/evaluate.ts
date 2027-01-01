import { encodeAbi, type AbiValue, type AbiValues } from "./abi.ts";
import type { AbiType, Hex, Policy } from "./index.ts";
import { preparePolicy } from "./policy.ts";
import { parseResponse, PolicyError, ResponseNumber, utf8 } from "./policy-json.ts";
import { at, type Expr } from "./policy-expression.ts";
import { arithmetic, check, integer, isCast, Numeric, numeric, unary } from "./policy-number.ts";

class Bytes {
  readonly hex: Hex;
  constructor(hex: Hex) { this.hex = hex; }
}

function kind(value: unknown): string {
  if (value instanceof ResponseNumber || value instanceof Numeric) return numeric(value).type;
  if (value instanceof Bytes) return "bytes";
  if (Array.isArray(value)) return "array";
  if (typeof value === "boolean") return "bool";
  return typeof value;
}

function array(value: unknown): unknown[] {
  check(Array.isArray(value), "Expected an array.");
  return value;
}

function bool(value: unknown) {
  check(typeof value === "boolean", "Expected a Boolean.");
  return value;
}

function string(value: unknown) {
  check(typeof value === "string", "Expected a string.");
  return value;
}

function field(value: unknown, name: string) {
  check(value && kind(value) === "object" && Object.hasOwn(value, name), `Missing field ${name}.`);
  return (value as Record<string, unknown>)[name];
}

function index(value: unknown, length: number) {
  const { n } = integer(value);
  check(n >= 0n && n < BigInt(length), "Index out of range.");
  return Number(n);
}

function compare(op: string, a: unknown, b: unknown) {
  if (op === "==" || op === "!=") {
    if (typeof a === "string" || typeof a === "boolean" || a instanceof Bytes) {
      check(kind(a) === kind(b), "Expected matching scalar types.");
      const equal = a instanceof Bytes && b instanceof Bytes ? a.hex === b.hex : a === b;
      return op === "==" ? equal : !equal;
    }
  }
  const x = numeric(a);
  const y = numeric(b);
  const diff = x.n * y.d - y.n * x.d;
  switch (op) {
    case "==": return diff === 0n;
    case "!=": return diff !== 0n;
    case "<": return diff < 0n;
    case "<=": return diff <= 0n;
    case ">": return diff > 0n;
    case ">=": return diff >= 0n;
    default: throw new Error("Unknown comparison.");
  }
}

function stringCall(op: string, s: string, b: unknown, c: unknown, reserve: (size: number) => void) {
  const size = utf8.encode(s).length;
  function substring(start: number, end: number) {
    reserve(utf8.encode(s.slice(start, end)).length);
    return s.slice(start, end);
  }
  switch (op) {
    case "trim": {
      let start = 0;
      let end = s.length;
      while (start < end && /[\t-\r ]/.test(s.charAt(start))) start++;
      while (end > start && /[\t-\r ]/.test(s.charAt(end - 1))) end--;
      return substring(start, end);
    }
    case "lower": reserve(size); return s.replace(/[A-Z]/g, ch => ch.toLowerCase());
    case "upper": reserve(size); return s.replace(/[a-z]/g, ch => ch.toUpperCase());
    case "concat": reserve(size + utf8.encode(string(b)).length); return s + string(b);
    case "prefix_strip":
      check(s.startsWith(string(b)), "Missing prefix.");
      reserve(size - utf8.encode(string(b)).length);
      return s.slice(string(b).length);
    case "suffix_strip":
      check(s.endsWith(string(b)), "Missing suffix.");
      reserve(size - utf8.encode(string(b)).length);
      return s.slice(0, s.length - string(b).length);
    case "slice": {
      const bytes = utf8.encode(s);
      const start = index(b, bytes.length + 1);
      const end = index(c, bytes.length + 1);
      const boundary = (i: number) => ((bytes[i] ?? 0) & 192) !== 128;
      check(start <= end && boundary(start) && boundary(end), "Expected ordered UTF-8 boundaries.");
      reserve(end - start);
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(start, end));
    }
    case "split_at": {
      const delimiter = string(b);
      const target = index(c, s.length + 1);
      let start = 0;
      for (let i = 0; i < target; i++) {
        const end = s.indexOf(delimiter, start);
        check(end >= 0, "Split index out of range.");
        start = end + delimiter.length;
      }
      const end = s.indexOf(delimiter, start);
      return substring(start, end < 0 ? s.length : end);
    }
    case "hex_to_bytes":
      check(s.length % 2 === 0 && /^[0-9a-fA-F]*$/.test(s), "Expected hexadecimal pairs.");
      reserve(s.length / 2);
      return new Bytes(`0x${s.toLowerCase()}`);
    case "parse_iso8601_ms": {
      check(/^\d{4}-\d\d-\d\dT\d\d:\d\d:[0-5]\d(?:\.\d{3})?Z$/.test(s), "Expected a UTC timestamp.");
      const date = new Date(s);
      check(Number.isFinite(date.getTime()) && date.toISOString() === (s.length === 20 ? s.slice(0, -1) + ".000Z" : s), "Invalid UTC date.");
      return new Numeric(BigInt(date.getTime()), "uint64");
    }
    default: throw new Error("Unknown string function.");
  }
}

class Evaluator {
  private steps = 16_384;
  private bytes = 1_048_576;
  private nesting = 0;
  readonly env = new Map<string, unknown>();

  private step() {
    check(this.steps-- > 0, "Program exceeds 16,384 steps.");
  }

  private reserve(size: number) {
    check(size <= 65_536, "String or byte sequence exceeds 65,536 bytes.");
    if (this.nesting) {
      this.bytes -= size;
      check(this.bytes >= 0, "Array operations exceed the byte limit.");
    }
  }

  private charge(value: unknown) {
    const size = value instanceof Bytes ? value.hex.length / 2 - 1 : typeof value === "string" ? utf8.encode(value).length : 0;
    this.reserve(size);
  }

  private collection({ op, args, names }: Expr, items: unknown[]) {
    const results: unknown[] = [];
    let acc = op === "fold" ? this.read(args[1]!) : undefined;
    let match = -1;
    this.nesting++;
    for (const [i, item] of items.entries()) {
      this.step();
      if (op === "fold") this.env.set(names[0]!, acc);
      this.env.set(names.at(-1)!, item);
      const result = this.read(args.at(-1)!);
      if (op === "fold") {
        check(kind(result) === kind(acc), "Fold changed accumulator type.");
        acc = result;
      } else if (op === "map") results.push(result);
      else if (bool(result)) {
        if (op === "filter") results.push(item);
        else {
          check(match < 0, "Multiple matches.");
          match = i;
        }
      }
    }
    for (const name of names) this.env.delete(name);
    this.nesting--;
    if (op === "fold") return acc;
    if (op !== "find_index") return results;
    check(match >= 0, "No match.");
    return new Numeric(BigInt(match), "uint256");
  }

  private median(items: unknown[]) {
    check(items.length % 2 === 1, "Expected an odd number of integers.");
    const sorted: Numeric[] = [];
    for (const item of items) {
      this.step();
      const x = integer(item);
      check(!sorted.length || sorted[0]?.type === x.type, "Expected matching integer types.");
      let i = sorted.length;
      while (i > 0) {
        this.step();
        if (sorted[i - 1]!.n <= x.n) break;
        i--;
      }
      sorted.splice(i, 0, x);
    }
    return sorted[Math.floor(sorted.length / 2)];
  }

  read(expr: Expr): unknown {
    this.step();
    const result = this.run(expr);
    check(result != null, "Null operand.");
    if (typeof result === "string") check(utf8.encode(result).length <= 65_536, "String exceeds 65,536 bytes.");
    return result;
  }

  private run(expr: Expr): unknown {
    const { op, args, names } = expr;
    if (op === "ref") return this.env.get(names[0]!);
    if (op === "literal") return expr.value;
    const a = this.read(args[0]!);
    switch (op) {
      case "field": return field(a, names[0]!);
      case "index": {
        const items = array(a);
        const i = index(this.read(args[1]!), items.length);
        this.step();
        return items[i];
      }
      case "!": return !bool(a);
      case "&&": return bool(a) && bool(this.read(args[1]!));
      case "||": return bool(a) || bool(this.read(args[1]!));
      case "map": case "fold": case "filter": case "find_index": return this.collection(expr, array(a));
      case "select_one":
        check(array(a).length === 1, "Expected exactly one element.");
        this.step();
        return array(a)[0];
      case "median": return this.median(array(a));
      case "find_one": {
        const literal = this.read(args[1]!);
        let match: unknown;
        this.nesting++;
        try {
          for (const item of array(a)) {
            this.step();
            const candidate = field(item, names[0]!);
            this.charge(candidate);
            this.charge(literal);
            if (compare("==", candidate, literal)) {
              check(match === undefined, "Multiple matches.");
              match = item;
            }
          }
        } finally {
          this.nesting--;
        }
        check(match !== undefined, "No match.");
        return match;
      }
    }
    const b = args[1] && this.read(args[1]);
    const c = args[2] && this.read(args[2]);
    if (op === "decimal" && a instanceof ResponseNumber && this.nesting) {
      this.bytes -= a.source.length;
      check(this.bytes >= 0, "Array operations exceed the byte limit.");
    } else this.charge(a);
    this.charge(b);
    if (isCast(op) || ["floor", "ceil", "decimal", "negate"].includes(op)) return unary(op, a);
    if (["==", "!=", "<", "<=", ">", ">="].includes(op)) return compare(op, a, b);
    if (["+", "-", "*", "/", "%", "**"].includes(op)) return arithmetic(op, a, b);
    if (op === "min" || op === "max" || op === "clamp") {
      const x = integer(a);
      const y = integer(b);
      check(x.type === y.type, "Expected matching integer types.");
      if (op === "min") return x.n < y.n ? x : y;
      if (op === "max") return x.n > y.n ? x : y;
      const z = integer(c);
      check(x.type === z.type && y.n <= z.n, "Invalid clamp bounds.");
      return x.n < y.n ? y : x.n > z.n ? z : x;
    }
    return stringCall(op, string(a), b, c, size => this.reserve(size));
  }

  convert(value: unknown, type: AbiType): AbiValue {
    if (typeof type === "object") {
      if ("array" in type) {
        const items = array(value);
        check(type.length === undefined || items.length === type.length, "Wrong array length.");
        const result: AbiValue[] = [];
        for (const item of items) {
          this.step();
          result.push(this.convert(item, type.array));
        }
        return result;
      }
      check(value && kind(value) === "object" && Object.keys(value).length === type.tuple.length, "Expected exact tuple fields.");
      return Object.fromEntries(type.tuple.map(f => {
        this.step();
        return [f.name, this.convert(field(value, f.name), f.type)];
      }));
    }
    if (type === "string") {
      const s = string(value);
      this.reserve(utf8.encode(s).length);
      return s;
    }
    if (type === "bool") return bool(value);
    if (isCast(type)) {
      const x = integer(value);
      check(x.type === type, `Expected ${type}. Use an explicit cast.`);
      return x.n;
    }
    check(value instanceof Bytes, "Use hex_to_bytes for byte values.");
    check(type === "bytes" || value.hex.length === (type === "address" ? 42 : 66), `Wrong length for ${type}.`);
    return value.hex;
  }
}

export function evaluatePolicy(policy: Policy, responseText: string, observedAtMs: number): {
  payload: Hex;
  values: AbiValues;
} {
  const { policy: { program, transport }, compiled: { ordered, outputs, guards } } = preparePolicy(policy);
  const evaluator = new Evaluator();
  evaluator.env.set("$", parseResponse(responseText, transport.maxBodyBytes));
  for (const { name, expr, path } of ordered) evaluator.env.set(name, at(path, () => evaluator.read(expr)));
  const values: AbiValues = Object.fromEntries(outputs.map(({ expr, name, type, path }) =>
    [name, at(path, () => evaluator.convert(evaluator.read(expr), type))]));
  const payload = at("policy.program.outputs", () => encodeAbi(program.outputs, values));
  if (!Number.isSafeInteger(observedAtMs) || observedAtMs < 1) throw new PolicyError("observedAtMs", "Expected Unix milliseconds.");
  evaluator.env.set("observedAtMs", new Numeric(BigInt(observedAtMs), "uint64"));
  for (const { expr, path } of guards) at(path, () => check(bool(evaluator.read(expr)), "Guard failed."));
  return { payload, values };
}
