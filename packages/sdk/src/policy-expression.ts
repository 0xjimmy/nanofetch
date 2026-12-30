import type { AbiType, Policy } from "./index.ts";
import { PolicyError, text } from "./policy-json.ts";
import { arithmeticType, check, isCast, Numeric } from "./policy-number.ts";

export interface Expr {
  op: string;
  args: Expr[];
  names: string[];
  value: unknown;
  depth: number;
}

const precedence = new Map([
  ["||", 1], ["&&", 2], ["==", 3], ["!=", 3], ["<", 4], ["<=", 4], [">", 4], [">=", 4],
  ["+", 5], ["-", 5], ["*", 6], ["/", 6], ["%", 6], ["**", 7],
]);
const signatures = new Map<string, string[]>([
  ...["trim", "lower", "upper", "hex_to_bytes", "parse_iso8601_ms"].map((op): [string, string[]] => [op, ["string"]]),
  ["slice", ["string", "integer", "integer"]], ["split_at", ["string", "string", "integer"]],
  ["prefix_strip", ["string", "string"]], ["suffix_strip", ["string", "string"]], ["concat", ["string", "string"]],
  ["median", ["array"]], ["select_one", ["array"]], ["find_one", ["array", "?"]],
  ["min", ["integer", "integer"]], ["max", ["integer", "integer"]], ["clamp", ["integer", "integer", "integer"]],
  ["decimal", ["?"]], ["floor", ["number"]], ["ceil", ["number"]],
  ["map", ["array", "?"]], ["filter", ["array", "bool"]], ["find_index", ["array", "bool"]],
  ["fold", ["array", "?", "?"]],
]);

function node(op: string, args: Expr[] = [], names: string[] = [], value?: unknown): Expr {
  const depth = 1 + Math.max(0, ...args.map(a => a.depth));
  check(depth <= 32, "Expression depth exceeds 32.");
  return { op, args, names, value, depth };
}

function parseExpression(source: string, path: string) {
  const token = /"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"|[A-Za-z_]\w*|0|[1-9]\d*|=>|\*\*|==|!=|<=|>=|&&|\|\||[.$()[\],!*%/+<>-]/y;
  let pos = 0;
  let current = "";
  function next() {
    const previous = current;
    while (/[ \r\n\t]/.test(source.charAt(pos))) pos++;
    token.lastIndex = pos;
    current = token.exec(source)?.[0] ?? "";
    if (!current && pos !== source.length) throw new PolicyError(path, "Invalid expression token.", pos);
    pos += current.length;
    return previous;
  }
  function take(expected: string) {
    check(current === expected, `Expected '${expected}'.`);
    next();
  }
  function identifier() {
    check(/^[A-Za-z_]\w{0,63}$/.test(current), "Expected an identifier.");
    return next();
  }
  function call(op: string, depth: number) {
    const signature = isCast(op) ? ["number"] : signatures.get(op);
    check(signature, `Unknown function ${op}.`);
    take("(");
    const args: Expr[] = [];
    const names: string[] = [];
    for (let i = 0; i < signature.length; i++) {
      if (i) take(",");
      if (i === 1 && ["map", "filter", "find_index"].includes(op)) {
        names.push(identifier());
        take("=>");
      } else if (i === 2 && op === "fold") {
        take("(");
        names.push(identifier());
        take(",");
        names.push(identifier());
        take(")");
        take("=>");
      } else if (i === 1 && op === "find_one") {
        names.push(identifier());
        take("==");
      }
      args.push(expression(depth + 1));
    }
    take(")");
    if (op === "find_one") check(args[1]?.op === "literal", "Expected a literal in find_one.");
    if (op === "split_at") check(args[1]?.op === "literal" && typeof args[1].value === "string" && args[1].value, "Expected a nonempty literal delimiter.");
    return node(op, args, names);
  }
  function expression(depth: number, min = 1): Expr {
    check(depth <= 32, "Expression depth exceeds 32.");
    let left: Expr;
    if (current === "(") {
      next();
      left = expression(depth + 1);
      take(")");
    } else if (current === "!" || current === "-") {
      left = node(next() === "!" ? "!" : "negate", [expression(depth + 1, 8)]);
    } else if (current.startsWith('"')) {
      left = node("literal", [], [], text(JSON.parse(next()), path));
    } else if (/^\d/.test(current)) {
      check(current.length <= 78, "Integer literal exceeds uint256.");
      left = node("literal", [], [], new Numeric(BigInt(next()), "uint256"));
    } else if (current === "true" || current === "false") {
      left = node("literal", [], [], next() === "true");
    } else {
      const name = current === "$" ? next() : identifier();
      left = current === "(" ? call(name, depth) : node("ref", [], [name]);
    }
    while (true) {
      if (current === ".") {
        next();
        left = node("field", [left], [identifier()]);
      } else if (current === "[") {
        next();
        left = node("index", [left, expression(depth + 1)]);
        take("]");
      } else {
        const priority = precedence.get(current) ?? 0;
        if (priority < min) return left;
        const op = next();
        left = node(op, [left, expression(depth + 1, priority + (op === "**" ? 0 : 1))]);
      }
    }
  }
  next();
  const result = expression(1);
  check(!current, "Unexpected expression input.");
  return result;
}

function dependencies(expr: Expr, bindings: Set<string>, guard = false) {
  const refs = new Set<string>();
  const locals = new Set<string>();
  function visit({ op, args, names }: Expr) {
    if (op === "ref") {
      const name = names[0]!;
      if (bindings.has(name)) refs.add(name);
      else check(name === "$" || locals.has(name) || (guard && name === "observedAtMs"), `Undefined name ${name}.`);
    }
    const body = ["map", "filter", "find_index", "fold"].includes(op);
    args.forEach((arg, i) => {
      if (body && i === args.length - 1) {
        for (const name of names) {
          check(!bindings.has(name) && !locals.has(name) && !["true", "false", "observedAtMs"].includes(name), `Invalid parameter ${name}.`);
          locals.add(name);
        }
        visit(arg);
        for (const name of names) locals.delete(name);
      } else visit(arg);
    });
  }
  visit(expr);
  return refs;
}

function expect(type: string, expected: string): void {
  if (type === "?" || expected === "?" || type === expected) return;
  if (expected === "array" && type.endsWith("[]")) return;
  if (type.endsWith("[]") && expected.endsWith("[]")) return expect(type.slice(0, -2), expected.slice(0, -2));
  if (expected === "number" && type === "decimal") return;
  if ((expected === "number" || expected === "integer") && isCast(type)) return;
  throw new Error(`Expected ${expected}, got ${type}.`);
}

function checkOutput(actual: string, abi: AbiType): void {
  if (actual === "?") return;
  if (typeof abi === "object") {
    if ("array" in abi) {
      expect(actual, "array");
      checkOutput(actual.slice(0, -2), abi.array);
    } else expect(actual, "object");
  } else if (isCast(abi)) {
    check(actual === abi, `Expected ${abi}. Use an explicit cast.`);
  } else expect(actual, abi === "address" || abi === "bytes32" ? "bytes" : abi);
}

function element(type: string) {
  expect(type, "array");
  return type === "?" ? "?" : type.slice(0, -2);
}

// Check even the branches that short-circuit or run over empty arrays.
function infer({ op, args, names, value }: Expr, env: Map<string, string>): string {
  if (op === "literal") return value instanceof Numeric ? value.type : typeof value === "string" ? "string" : "bool";
  if (op === "ref") return env.get(names[0]!) ?? "?";
  const types: string[] = [];
  const collection = ["map", "filter", "find_index", "fold"].includes(op);
  for (const arg of args) {
    if (collection && types.length === args.length - 1) {
      if (op === "fold") env.set(names[0]!, types[1]!);
      env.set(names.at(-1)!, element(types[0]!));
    }
    types.push(infer(arg, env));
  }
  if (collection) for (const name of names) env.delete(name);
  const a = types[0]!;
  const b = types[1]!;
  if (op === "field") { expect(a, "object"); return "?"; }
  if (op === "index") { expect(b, "integer"); return element(a); }
  if (isCast(op)) { expect(a, "number"); return op; }
  if (op === "!" || op === "&&" || op === "||") {
    for (const type of types) expect(type, "bool");
    return "bool";
  }
  if (op === "negate") { expect(a, "number"); return a.startsWith("u") ? "int256" : a; }
  if (op === "==" || op === "!=") {
    for (const type of types) check(!type.endsWith("[]"), "Expected scalar operands.");
    if (a !== "?" && b !== "?" && a !== b) { expect(a, "number"); expect(b, "number"); }
    return "bool";
  }
  if (precedence.has(op)) {
    for (const type of types) expect(type, op === "%" || op === "**" ? "integer" : "number");
    if (["<", "<=", ">", ">="].includes(op)) return "bool";
    if (op === "**") check(b === "?" || b.startsWith("u"), "Expected unsigned exponent.");
    return a === "?" || b === "?" ? "?" : arithmeticType(op, a, b);
  }
  signatures.get(op)?.forEach((expected, i) => expect(types[i]!, expected));
  switch (op) {
    case "decimal": if (a !== "string") expect(a, "number"); return "decimal";
    case "floor": case "ceil": return a;
    case "min": case "max": case "clamp": {
      const known = types.find(t => t !== "?") ?? "?";
      for (const type of types) expect(type, known);
      return known;
    }
    case "map": return b + "[]";
    case "filter": return element(a) + "[]";
    case "fold": expect(types[2]!, b); return b;
    case "find_index": return "uint256";
    case "select_one": return element(a);
    case "find_one": expect(element(a), "object"); return "?";
    case "median": expect(element(a), "integer"); return element(a);
    case "parse_iso8601_ms": return "uint64";
    case "hex_to_bytes": return "bytes";
    default: return "string";
  }
}

export function at<T>(path: string, run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof PolicyError) throw error;
    throw new PolicyError(path, error instanceof Error ? error.message : "Evaluation failed.");
  }
}

export function compileProgram(program: Policy["program"]) {
  const types = new Map<string, string>([["observedAtMs", "uint64"]]);
  const names = new Set(Object.keys(program.bindings).sort());
  function compile(source: string, path: string, guard = false) {
    return at(path, () => {
      const expr = parseExpression(source, path);
      return { expr, path, deps: dependencies(expr, names, guard) };
    });
  }
  const pending = Array.from(names, name => ({
    name, ...compile(program.bindings[name]!, "policy.program.bindings." + name),
  }));
  const ordered = [];
  while (pending.length) {
    const i = pending.findIndex(item => Array.from(item.deps).every(dep => types.has(dep)));
    if (i < 0) throw new PolicyError(pending[0]!.path, "Binding cycle.");
    const item = pending.splice(i, 1)[0]!;
    types.set(item.name, at(item.path, () => infer(item.expr, types)));
    ordered.push(item);
  }
  const outputs = program.outputs.map(({ expr, name, type }, i) => {
    const item = compile(expr, `policy.program.outputs[${i}].expr`);
    at(item.path, () => checkOutput(infer(item.expr, types), type));
    return { ...item, name, type };
  });
  const guards = program.requires.map((source, i) => {
    const item = compile(source, `policy.program.requires[${i}]`, true);
    at(item.path, () => check(["?", "bool"].includes(infer(item.expr, types)), "Expected a Boolean guard."));
    return item;
  });
  return { ordered, outputs, guards };
}
