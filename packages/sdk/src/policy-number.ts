import { ResponseNumber } from "./policy-json.ts";

const limit = (1n << 256n) - 1n;

export function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

export function isCast(name: string) {
  const match = /^u?int([1-9]\d{0,2})$/.exec(name);
  return match && Number(match[1]) <= 256 && Number(match[1]) % 8 === 0;
}

export class Numeric {
  readonly n: bigint;
  readonly type: string;
  readonly d: bigint;
  constructor(n: bigint, type: string, d = 1n) {
    this.n = n;
    this.type = type;
    this.d = d;
    if (type === "decimal") {
      check(n >= -limit && n <= limit && d <= limit, "Decimal overflow.");
    } else {
      const width = Number(type.replace(/^u?int/, ""));
      const convert = type.startsWith("u") ? BigInt.asUintN : BigInt.asIntN;
      check(convert(width, n) === n, `Integer overflow for ${type}.`);
    }
  }
}

function fraction(n: bigint, d: bigint): Numeric {
  check(d !== 0n, "Division by zero.");
  if (d < 0n) return fraction(-n, -d);
  let a = n < 0n ? -n : n;
  let b = d;
  while (b) [a, b] = [b, a % b];
  return new Numeric(n / a, "decimal", d / a);
}

export function decimal(value: unknown) {
  if (value instanceof Numeric) return fraction(value.n, value.d);
  const source = value instanceof ResponseNumber ? value.source : value;
  check(typeof source === "string", "Expected a decimal string or number.");
  const parts = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(source);
  check(parts, "Invalid decimal.");
  const digits = (parts[2] + (parts[3] ?? "")).replace(/^0+/, "");
  if (!digits) return fraction(0n, 1n);
  let end = digits.length;
  while (digits[end - 1] === "0") end--;
  const places = (parts[3]?.length ?? 0) - Number(parts[4] ?? 0) - (digits.length - end);
  check(places <= 77 && end - places <= 78, "Decimal precision or magnitude exceeds the limit.");
  const n = BigInt(parts[1] + digits.slice(0, end));
  return places < 0 ? fraction(n * 10n ** BigInt(-places), 1n) : fraction(n, 10n ** BigInt(places));
}

export function numeric(value: unknown): Numeric {
  if (value instanceof ResponseNumber) {
    check(value.source.length <= 79 && /^-?\d+$/.test(value.source), "Expected an integer. Use decimal for fractions or exponents.");
    const n = BigInt(value.source);
    return new Numeric(n, n < 0n ? "int256" : "uint256");
  }
  check(value instanceof Numeric, "Expected a number.");
  return value;
}

export function integer(value: unknown) {
  const x = numeric(value);
  check(x.type !== "decimal", "Expected an integer.");
  return x;
}

export function unary(op: string, value: unknown) {
  if (op === "decimal") return decimal(value);
  const x = numeric(value);
  if (op === "negate") return new Numeric(-x.n, x.type.startsWith("u") ? "int256" : x.type, x.d);
  const n = x.n / x.d;
  if (op === "floor" || op === "ceil") {
    const r = x.n % x.d;
    return new Numeric(n + (op === "floor" && r < 0n ? -1n : op === "ceil" && r > 0n ? 1n : 0n), x.type);
  }
  check(!op.startsWith("u") || x.n >= 0n, "Cannot cast a negative value to unsigned.");
  return new Numeric(n, op);
}

export function arithmeticType(op: string, a: string, b: string) {
  if (op === "**") {
    check(b.startsWith("u") && a !== "decimal", "Expected an integer base and unsigned exponent.");
    return a;
  }
  if (a === "decimal" || b === "decimal") {
    check(op !== "%", "Remainder requires integers.");
    return "decimal";
  }
  check(a[0] === b[0], "Cast integers to the same sign before arithmetic.");
  return Number(a.replace(/^u?int/, "")) >= Number(b.replace(/^u?int/, "")) ? a : b;
}

export function arithmetic(op: string, left: unknown, right: unknown) {
  const a = numeric(left);
  const b = numeric(right);
  const type = arithmeticType(op, a.type, b.type);
  if (op === "**") {
    check(b.n <= 255n, "Exponent exceeds 255.");
    return new Numeric(a.n ** b.n, type);
  }
  if (op === "/" || op === "%") check(b.n !== 0n, "Division by zero.");
  if (type === "decimal") {
    if (op === "*") return fraction(a.n * b.n, a.d * b.d);
    if (op === "/") return fraction(a.n * b.d, a.d * b.n);
    return fraction(a.n * b.d + (op === "+" ? b.n : -b.n) * a.d, a.d * b.d);
  }
  switch (op) {
    case "+": return new Numeric(a.n + b.n, type);
    case "-": return new Numeric(a.n - b.n, type);
    case "*": return new Numeric(a.n * b.n, type);
    case "/": return new Numeric(a.n / b.n, type);
    case "%": return new Numeric(a.n % b.n, type);
    default: throw new Error("Unknown operator.");
  }
}
