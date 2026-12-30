import { decodeAbiParameters, encodeAbiParameters, isHex, size, type AbiParameter, type Hex } from "viem";
import type { AbiField, AbiType } from "./index.ts";
import { utf8 } from "./policy-json.ts";
import { isCast } from "./policy-number.ts";

export type AbiSchema = readonly AbiField[];
export type AbiValue = bigint | boolean | string | AbiValue[] | AbiValues;
export interface AbiValues { [name: string]: AbiValue }

const limit = 65_536;

function requireAbi(valid: unknown): asserts valid {
  if (!valid) throw new Error("Invalid ABI schema, value or payload.");
}

function parameter(type: AbiType, depth: number, decoding: boolean): AbiParameter {
  requireAbi(depth <= 32);
  if (typeof type === "string") {
    requireAbi(["bool", "address", "bytes32", "bytes", "string"].includes(type) || isCast(type));
    return { type };
  }
  if ("array" in type) {
    const { length } = type;
    requireAbi(Object.keys(type).length === ("length" in type ? 2 : 1));
    requireAbi(!("length" in type) || (length !== undefined && Number.isSafeInteger(length) && length > 0));
    const item = parameter(type.array, depth + 1, decoding);
    return { ...item, type: `${item.type}[${length ?? ""}]` };
  }
  requireAbi(Object.keys(type).length === 1);
  return tuple(type.tuple, depth + 1, decoding);
}

function tuple(fields: AbiSchema, depth: number, decoding: boolean): AbiParameter {
  requireAbi(Array.isArray(fields) && fields.length > 0);
  const names = new Set<string>();
  const components = Array.from(fields, field => {
    const { name } = field;
    requireAbi((depth === 0 || Object.keys(field).length === 2) && typeof name === "string" &&
      /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name) && !names.has(name));
    names.add(name);
    // viem assigns decoded fields to a plain object. Avoid the __proto__ setter.
    const key = decoding && name === "__proto__" ? "$__proto__" : name;
    return { name: key, ...parameter(field.type, depth, decoding) };
  });
  return { type: "tuple", components };
}

export function toViemAbiParameter(schema: AbiSchema): AbiParameter {
  return tuple(schema, 0, false);
}

export function abiSignature(schema: AbiSchema): string {
  function signature(param: AbiParameter): string {
    if (!("components" in param)) return param.type;
    return "(" + param.components.map(signature).join(",") + ")" + param.type.slice("tuple".length);
  }
  return signature(toViemAbiParameter(schema));
}

function checkHex(value: unknown): asserts value is Hex {
  requireAbi(isHex(value, { strict: false, even: true }) && size(value) <= limit && /^0x[0-9a-f]*$/.test(value));
}

function checkedValues(param: AbiParameter, input: unknown, decoding: boolean): AbiValues {
  // Bound aggregate input before viem allocates the encoded payload.
  let remaining = limit;
  function charge(bytes: number) {
    remaining -= bytes;
    requireAbi(remaining >= 0);
  }

  function visit(param: AbiParameter, value: unknown): AbiValue {
    const { type } = param;
    const array = /\[(\d*)\]$/.exec(type);
    if (array) {
      requireAbi(Array.isArray(value) && value.length <= limit / 32 &&
        (!array[1] || value.length === Number(array[1])));
      if (!array[1]) charge(32);
      const item = { ...param, type: type.slice(0, array.index) };
      return Array.from(value, element => visit(item, element));
    }
    if ("components" in param) {
      requireAbi(value && typeof value === "object" && !Array.isArray(value) &&
        Object.keys(value).length === param.components.length);
      return Object.fromEntries(param.components.map(field => {
        const key = field.name;
        requireAbi(key && Object.hasOwn(value, key));
        return [key === "$__proto__" ? "__proto__" : key, visit(field, Reflect.get(value, key))];
      }));
    }
    charge(32);
    switch (type) {
      case "bool":
        requireAbi(typeof value === "boolean");
        return value;
      case "string":
        requireAbi(typeof value === "string" && value.length <= remaining && value.isWellFormed());
        charge(utf8.encode(value).length);
        return value;
      case "address": case "bytes32": case "bytes":
        if (decoding && type === "address" && typeof value === "string") return value.toLowerCase();
        checkHex(value);
        if (type === "bytes") charge(size(value));
        else requireAbi(size(value) === (type === "address" ? 20 : 32));
        return value;
      default:
        if (decoding && typeof value === "number") return BigInt(value);
        // viem checks the signed or unsigned range for the declared width on encode.
        requireAbi(typeof value === "bigint");
        return value;
    }
  }
  const values = visit(param, input);
  requireAbi(typeof values === "object" && !Array.isArray(values));
  return values;
}

/** Encode one struct. Use bigint for integers and lowercase 0x hex for binary fields. */
export function encodeAbi(schema: AbiSchema, values: AbiValues): Hex {
  const param = toViemAbiParameter(schema);
  const encoded = encodeAbiParameters([param], [checkedValues(param, values, false)]);
  requireAbi(size(encoded) <= limit);
  return encoded;
}

export function createAbiDecoder(schema: AbiSchema): (payload: Hex) => AbiValues {
  const param = tuple(schema, 0, true);
  return payload => {
    checkHex(payload);
    const [decoded] = decodeAbiParameters([param], payload);
    const values = checkedValues(param, decoded, true);
    requireAbi(encodeAbiParameters([param], [decoded]).toLowerCase() === payload);
    return values;
  };
}

export function decodeAbi(schema: AbiSchema, payload: Hex): AbiValues {
  return createAbiDecoder(schema)(payload);
}
