import type { DecodedObservation, DecodedOutputValue, OutputField, ProverObserveEnvelope } from "../types.ts";
import { bytesToHex, sha256Hex } from "./policy.ts";

const headerLength = 181;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const integerType = /^([ui])(8|16|32|64|128)$/;
const fixedBytesType = /^bytes([1-9]|[12][0-9]|3[0-2])$/;

export function formatScaledDecimal(rawIntString: string, scale: number): string {
  if (!/^-?\d+$/.test(rawIntString) || !Number.isInteger(scale) || scale < 0 || scale > 38) {
    throw new TypeError("Invalid scaled integer or scale");
  }
  const negative = rawIntString.startsWith("-");
  const magnitude = rawIntString.slice(negative ? 1 : 0).replace(/^0+(?=\d)/, "");
  const sign = negative && magnitude !== "0" ? "-" : "";
  if (scale === 0) return sign + magnitude;
  const digits = magnitude.padStart(scale + 1, "0");
  return `${sign}${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

function readBase64(value: string): Uint8Array {
  const clean = value.replace(/[\r\n]/g, "");
  if (clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) {
    throw new TypeError("Invalid base64 payload");
  }
  return Uint8Array.from(atob(clean), (char) => char.charCodeAt(0));
}

function readTime(view: DataView, offset: number): number {
  const time = view.getBigUint64(offset);
  if (time > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("Payload timestamp is not a safe integer");
  return Number(time);
}

export async function decodeCanonicalPayload(
  base64OrBytes: string | Uint8Array,
  outputSchema: readonly OutputField[],
): Promise<DecodedObservation> {
  const raw = typeof base64OrBytes === "string" ? readBase64(base64OrBytes) : base64OrBytes;
  if (raw.byteLength < headerLength) throw new RangeError("Payload is shorter than its 181-byte header");
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const version = view.getUint16(0);
  if (version !== 2) throw new TypeError("Unsupported payload version");
  const flag = view.getUint8(138);
  if (flag > 1) throw new TypeError("Invalid hasSourceTime flag");
  const sourceTimestampMs = readTime(view, 139);
  if (flag === 0 && sourceTimestampMs !== 0) throw new TypeError("Source timestamp must be zero without source time");
  const resultLen = view.getUint16(179);
  if (raw.byteLength - headerLength !== resultLen) throw new RangeError("Payload body does not match resultLen");

  const header = {
    version,
    feedId: bytesToHex(raw.subarray(2, 34)),
    policyHash: bytesToHex(raw.subarray(34, 66)),
    requestHash: bytesToHex(raw.subarray(66, 98)),
    caBundleHash: bytesToHex(raw.subarray(98, 130)),
    startedAtMs: readTime(view, 130),
    hasSourceTime: flag === 1,
    sourceTimestampMs: flag === 0 ? null : sourceTimestampMs,
    challenge: bytesToHex(raw.subarray(147, 179)),
    resultLen,
  };

  let offset = headerLength;
  function take(length: number, field: OutputField): Uint8Array {
    if (offset + length > raw.byteLength) throw new RangeError(`Truncated payload for ${field.name ?? field.type}`);
    const start = offset;
    offset += length;
    return raw.subarray(start, offset);
  }

  function lengthPrefix(field: OutputField): number {
    const prefix = take(2, field);
    const length = new DataView(prefix.buffer, prefix.byteOffset, 2).getUint16(0);
    if (field.maxLen !== undefined && length > field.maxLen) {
      throw new RangeError(`${field.name ?? field.type} exceeds maxLen`);
    }
    return length;
  }

  function decodeField(field: OutputField): unknown {
    const integer = integerType.exec(field.type);
    if (integer) {
      const bits = Number(integer[2]);
      const bytes = take(bits / 8, field);
      let value = 0n;
      for (const byte of bytes) value = (value << 8n) | BigInt(byte);
      if (integer[1] === "i" && ((bytes[0] ?? 0) & 0x80) !== 0) value -= 1n << BigInt(bits);
      return String(value);
    }
    switch (field.type) {
      case "bool": {
        const value = take(1, field)[0];
        if (value !== 0 && value !== 1) throw new TypeError("Invalid bool byte");
        return value === 1;
      }
      case "address":
        return "0x" + bytesToHex(take(20, field));
      case "utf8":
        return utf8.decode(take(lengthPrefix(field), field));
      case "bytes":
        return "0x" + bytesToHex(take(lengthPrefix(field), field));
      case "list": {
        const count = lengthPrefix(field);
        const item = field.items;
        if (!item) throw new TypeError("List needs an item schema");
        if (count > raw.byteLength - offset) throw new RangeError("List count exceeds remaining payload bytes");
        return Array.from({ length: count }, () => decodeField(item));
      }
      case "struct":
        if (!field.fields?.length) throw new TypeError("Struct needs a field schema");
        return Object.fromEntries(field.fields.map((child) => [child.name ?? "", decodeField(child)]));
      default: {
        const width = fixedBytesType.exec(field.type)?.[1];
        if (width === undefined) throw new TypeError(`Unsupported output type ${field.type}`);
        return "0x" + bytesToHex(take(Number(width), field));
      }
    }
  }

  const decoded = outputSchema.map((field): [string, DecodedOutputValue] => {
    const fieldValue = decodeField(field);
    const formatted: DecodedOutputValue = { raw: fieldValue, type: field.type };
    if (typeof fieldValue === "string" && integerType.test(field.type) && field.scale !== undefined) {
      formatted.scale = field.scale;
      formatted.display = formatScaledDecimal(fieldValue, field.scale);
    }
    return [field.name ?? "", formatted];
  });
  if (offset !== raw.byteLength) throw new RangeError("Trailing bytes in payload body");

  return {
    header,
    values: Object.fromEntries(decoded.map(([name, field]) => [name, field.raw])),
    formatted: Object.fromEntries(decoded),
    observationDigest: await sha256Hex("nanofetch:observe:v2", raw),
  };
}

export function extractCanonicalPayloadB64(envelope: ProverObserveEnvelope): string | null {
  if (typeof envelope.canonicalPayload === "string" && envelope.canonicalPayload) return envelope.canonicalPayload;
  const nested = envelope.rawEvidence?.canonicalPayload;
  return typeof nested === "string" && nested ? nested : null;
}
