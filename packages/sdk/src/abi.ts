import type { Policy, SolType } from "./index.ts";

export type AbiSchema = readonly Pick<Policy["program"]["outputs"][number], "name" | "solType">[];
export type AbiValue = bigint | boolean | string | AbiValue[] | AbiValues;
export interface AbiValues { [name: string]: AbiValue }

const limit = 65_536;
const word = 32;
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function requireAbi(valid: unknown): asserts valid {
  if (!valid) throw new Error("Invalid ABI schema, value or payload.");
}

type Layout = { dynamic: boolean; head: number } & (
  | { kind: "tuple"; fields: { name: string; layout: Layout }[]; body: number }
  | { kind: "array"; item: Layout; length: number | undefined }
  | { kind: "integer"; signed: boolean; width: number }
  | { kind: "bool" | "address" | "bytes32" | "bytes" | "string" }
);

function layout(type: SolType, depth = 0): Layout {
  requireAbi(depth <= 32);
  if (typeof type === "string") {
    switch (type) {
      case "bytes": case "string": return { kind: type, dynamic: true, head: word };
      case "bool": case "address": case "bytes32": return { kind: type, dynamic: false, head: word };
    }
    const match = /^(u?int)([1-9][0-9]{0,2})$/.exec(type);
    const width = Number(match?.[2]);
    requireAbi(match && width <= 256 && width % 8 === 0);
    return { kind: "integer", signed: match[1] === "int", width, dynamic: false, head: word };
  }
  if ("array" in type) {
    const { length } = type;
    requireAbi(Object.keys(type).length === ("length" in type ? 2 : 1));
    requireAbi(!("length" in type) || (length !== undefined && Number.isSafeInteger(length) && length > 0));
    const item = layout(type.array, depth + 1);
    const dynamic = length === undefined || item.dynamic;
    return { kind: "array", item, length, dynamic, head: dynamic ? word : length * item.head };
  }
  requireAbi(Object.keys(type).length === 1 && Array.isArray(type.tuple) && type.tuple.length);
  const names = new Set<string>();
  const fields = type.tuple.map(field => {
    const { name } = field;
    requireAbi(Object.keys(field).length === 2 && typeof name === "string" &&
      /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name) && !names.has(name));
    names.add(name);
    return { name, layout: layout(field.type, depth + 1) };
  });
  const dynamic = fields.some(field => field.layout.dynamic);
  const body = fields.reduce((size, field) => size + field.layout.head, 0);
  return { kind: "tuple", fields, body, dynamic, head: dynamic ? word : body };
}

function struct(schema: AbiSchema) {
  return layout({ tuple: schema.map(({ name, solType }) => ({ name, type: solType })) }, -1);
}

export function abiSignature(schema: AbiSchema): string {
  function signature(node: Layout): string {
    switch (node.kind) {
      case "tuple": return "(" + node.fields.map(field => signature(field.layout)).join(",") + ")";
      case "array": return signature(node.item) + "[" + (node.length ?? "") + "]";
      case "integer": return (node.signed ? "int" : "uint") + node.width;
      default: return node.kind;
    }
  }
  return signature(struct(schema));
}

function fromHex(value: unknown): Uint8Array {
  requireAbi(typeof value === "string" && value.length <= 2 + 2 * limit &&
    value.length % 2 === 0 && /^0x[0-9a-f]*$/.test(value));
  const bytes = new Uint8Array(value.length / 2 - 1);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(value.slice(2 + i * 2, 4 + i * 2), 16);
  return bytes;
}

function hex(bytes: Uint8Array) {
  return "0x" + Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

// Reserve each head before visiting its tails. The same cursor determines every
// offset on write and checks it on read. Never follow an offset from the wire.
function codec(buffer: Uint8Array, writing: boolean) {
  let end = 0;
  function reserve(size: number) {
    const start = end;
    end += size;
    requireAbi(end <= buffer.length);
    return start;
  }

  function integer(at: number, value?: bigint) {
    if (writing) {
      requireAbi(typeof value === "bigint");
      let bits = value;
      for (let i = word - 1; i >= 0; i--) {
        buffer[at + i] = Number(bits & 255n);
        bits >>= 8n;
      }
      return value;
    }
    return BigInt(hex(buffer.subarray(at, at + word)));
  }

  function size(at: number, value?: number) {
    const n = integer(at, value === undefined ? undefined : BigInt(value));
    requireAbi(n <= BigInt(limit));
    return Number(n);
  }

  function visit(node: Layout, at: number, base: number, value?: AbiValue): AbiValue {
    if (node.dynamic) {
      requireAbi(size(at, end - base) === end - base);
      at = end;
    }
    switch (node.kind) {
      case "tuple": {
        const fields = value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
        requireAbi(!writing || (fields && Object.keys(fields).length === node.fields.length));
        if (node.dynamic) reserve(node.body);
        let cursor = at;
        return Object.fromEntries(node.fields.map(({ name, layout }) => {
          requireAbi(!fields || Object.hasOwn(fields, name));
          const result = visit(layout, cursor, at, fields?.[name]);
          cursor += layout.head;
          return [name, result];
        }));
      }
      case "array": {
        const items = Array.isArray(value) ? value : undefined;
        const count = node.length ?? size(reserve(word), items?.length);
        requireAbi(!writing || items?.length === count);
        if (node.dynamic) at = reserve(count * node.item.head);
        return Array.from({ length: count }, (_, i) => visit(node.item, at + i * node.item.head, at, items?.[i]));
      }
      case "integer": {
        const bits = integer(at, typeof value === "bigint" ? value : undefined);
        const n = node.signed && !writing ? BigInt.asIntN(256, bits) : bits;
        requireAbi((node.signed ? BigInt.asIntN : BigInt.asUintN)(node.width, n) === n);
        return n;
      }
      case "bool": {
        const n = integer(at, typeof value === "boolean" ? BigInt(value) : undefined);
        requireAbi(n <= 1n);
        return n === 1n;
      }
      case "address": case "bytes32": {
        const start = at + (node.kind === "address" ? 12 : 0);
        if (writing) {
          const bytes = fromHex(value);
          requireAbi(bytes.length === at + word - start);
          buffer.set(bytes, start);
        }
        requireAbi(buffer.subarray(at, start).every(b => b === 0));
        return hex(buffer.subarray(start, at + word));
      }
      case "bytes": case "string": {
        let input: Uint8Array | undefined;
        if (writing) {
          requireAbi(typeof value === "string" && value.length <= 2 * limit + 2);
          input = node.kind === "bytes" ? fromHex(value) : utf8Encoder.encode(value);
        }
        const length = size(reserve(word), input?.length);
        const start = reserve(Math.ceil(length / word) * word);
        if (input) buffer.set(input, start);
        requireAbi(buffer.subarray(start + length, end).every(b => b === 0));
        const bytes = buffer.subarray(start, start + length);
        if (node.kind === "bytes") return hex(bytes);
        const text = utf8Decoder.decode(bytes);
        requireAbi(!writing || text === value);
        return text;
      }
    }
  }

  return (root: Layout, values?: AbiValues) => {
    const result = visit(root, reserve(root.head), 0, values);
    requireAbi(typeof result === "object" && !Array.isArray(result));
    requireAbi(writing || end === buffer.length);
    return { result, bytes: buffer.subarray(0, end) };
  };
}

export function createAbiDecoder(schema: AbiSchema): (payload: string) => AbiValues {
  const root = struct(schema);
  return payload => codec(fromHex(payload), false)(root).result;
}

/** Encode one struct. Use bigint for integers and lowercase 0x hex for binary fields. */
export function encodeAbi(schema: AbiSchema, values: AbiValues): string {
  return hex(codec(new Uint8Array(limit), true)(struct(schema), values).bytes);
}

export function decodeAbi(schema: AbiSchema, payload: string): AbiValues {
  return createAbiDecoder(schema)(payload);
}
