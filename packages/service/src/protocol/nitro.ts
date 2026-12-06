import type { FeedPolicy, PayloadHeader } from "../types.ts";
import { BUNDLED_MEASUREMENTS } from "./catalog.generated.ts";
import { bytesToHex, sha256Bytes, sha256Hex } from "./policy.ts";

export const MAX_ATTESTATION_BYTES = 16 << 10;
export const DEFAULT_TIMEOUT_MS = 10_000;
export const MAX_TIMEOUT_MS = 30_000;

// Official AWS Nitro Enclaves Root-G1 CA certificate (copied verbatim from packages/tee/protocol/cose.go).
export const AWS_NITRO_ROOT_PEM = `-----BEGIN CERTIFICATE-----
MIICETCCAZagAwIBAgIRAPkxdWgbkK/hHUbMtOTn+FYwCgYIKoZIzj0EAwMwSTEL
MAkGA1UEBhMCVVMxDzANBgNVBAoMBkFtYXpvbjEMMAoGA1UECwwDQVdTMRswGQYD
VQQDDBJhd3Mubml0cm8tZW5jbGF2ZXMwHhcNMTkxMDI4MTMyODA1WhcNNDkxMDI4
MTQyODA1WjBJMQswCQYDVQQGEwJVUzEPMA0GA1UECgwGQW1hem9uMQwwCgYDVQQL
DANBV1MxGzAZBgNVBAMMEmF3cy5uaXRyby1lbmNsYXZlczB2MBAGByqGSM49AgEG
BSuBBAAiA2IABPwCVOumCMHzaHDimtqQvkY4MpJzbolL//Zy2YlES1BR5TSksfbb
48C8WBoyt7F2Bw7eEtaaP+ohG2bnUs990d0JX28TcPQXCEPZ3BABIeTPYwEoCWZE
h8l5YoQwTcU/9KNCMEAwDwYDVR0TAQH/BAUwAwEB/zAdBgNVHQ4EFgQUkCW1DdkF
R+eWw5b6cp3PmanfS5YwDgYDVR0PAQH/BAQDAgGGMAoGCCqGSM49BAMDA2kAMGYC
MQCjfy+Rocm9Xue4YnwWmNJVA44fA0P5W2OpYow9OYCVRaEevL8uO1XYru5xtMPW
rfMCMQCi85sWBbJwKKXdS6BptQFuZbT73o/gBh1qUxl/nNr12UO8Yfwr6wPLb+6N
IwLz3/Y=
-----END CERTIFICATE-----`;

export interface NitroTrustConfig {
  rootPem?: string;
  expectedPcrs: readonly [string, string, string];
  trustedCaHashes?: readonly string[];
}

export interface VerifiedNitroAttestation {
  timestampMs: number;
  pcrs: [string, string, string];
  userDataHex: string;
  nonceHex: string;
  validFromMs: number;
  validUntilMs: number;
}

type NitroAttestationOptions = {
  trustedRootPem?: string;
  expectedPcrs: readonly [string, string, string];
  expectedUserDataHex: string;
};

export interface NitroProofCertificate {
  /** DER subject contents, padded to 191 bytes, followed by the content length. */
  subject: Uint8Array;
  /** The 96-byte P-384 point, without the uncompressed point prefix. */
  key: Uint8Array;
  notBeforeMs: number;
  notAfterMs: number;
  pathLength: number | undefined;
}

const HASH_384_HEX = /^[0-9a-f]{96}$/;
const HASH_256_HEX = /^[0-9a-f]{64}$/;
const OID_EC_PUBLIC_KEY = "1.2.840.10045.2.1";
const OID_SECP384R1 = "1.3.132.0.34";
const OID_ECDSA_SHA384 = "1.2.840.10045.4.3.3";
const OID_ECDSA_SHA256 = "1.2.840.10045.4.3.2";
const OID_KEY_USAGE = "2.5.29.15";
const OID_BASIC_CONSTRAINTS = "2.5.29.19";

const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const textEncoder = new TextEncoder();

function readBase64Strict(value: string, label: string, maxBytes: number): Uint8Array<ArrayBuffer> {
  const clean = value.replace(/[\r\n]/g, "");
  if (!clean || clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) {
    throw new TypeError(`Invalid base64 ${label}`);
  }
  const binary = atob(clean);
  if (binary.length === 0 || binary.length > maxBytes) {
    throw new RangeError(`Invalid ${label} byte length`);
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < left.byteLength; i++) diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  return diff === 0;
}

function parseRootCertPem(pem: string): Uint8Array<ArrayBuffer> {
  const matches = [...pem.matchAll(/-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/g)];
  if (matches.length !== 1 || !matches[0]?.[1]) {
    throw new TypeError("Invalid Nitro root certificate PEM");
  }
  return readBase64Strict(matches[0][1].replace(/\s+/g, ""), "root certificate", MAX_ATTESTATION_BYTES);
}

// ---- Minimal strict CBOR codec matching fxamacker/cbor options in packages/tee/protocol/cose.go ----

interface CborItem {
  value: unknown;
  raw: Uint8Array;
  nextOffset: number;
}

function cborLengthHeader(major: number, length: number): number[] {
  if (length < 24) return [(major << 5) | length];
  if (length < 0x100) return [(major << 5) | 24, length];
  if (length < 0x10000) return [(major << 5) | 25, length >> 8, length & 0xff];
  return [
    (major << 5) | 26,
    (length >>> 24) & 0xff,
    (length >>> 16) & 0xff,
    (length >>> 8) & 0xff,
    length & 0xff,
  ];
}

function encodeSigStructure(protectedBytes: Uint8Array, payloadBytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const sigLabel = textEncoder.encode("Signature1");
  const parts = [
    new Uint8Array([0x84]), // array(4)
    new Uint8Array(cborLengthHeader(3, sigLabel.byteLength)),
    sigLabel,
    new Uint8Array(cborLengthHeader(2, protectedBytes.byteLength)),
    protectedBytes,
    new Uint8Array([0x40]), // empty bstr
    new Uint8Array(cborLengthHeader(2, payloadBytes.byteLength)),
    payloadBytes,
  ];
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.byteLength;
  }
  return out;
}

function decodeCborUint(bytes: Uint8Array, offset: number, additional: number): { value: number; offset: number } {
  if (additional < 24) return { value: additional, offset };
  if (additional === 24) {
    const b = bytes[offset];
    if (b === undefined) throw new RangeError("Truncated CBOR uint8");
    return { value: b, offset: offset + 1 };
  }
  if (additional === 25) {
    if (offset + 2 > bytes.byteLength) throw new RangeError("Truncated CBOR uint16");
    return { value: ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0), offset: offset + 2 };
  }
  if (additional === 26) {
    if (offset + 4 > bytes.byteLength) throw new RangeError("Truncated CBOR uint32");
    const v = new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0);
    return { value: v, offset: offset + 4 };
  }
  if (additional === 27) {
    if (offset + 8 > bytes.byteLength) throw new RangeError("Truncated CBOR uint64");
    const v = new DataView(bytes.buffer, bytes.byteOffset + offset, 8).getBigUint64(0);
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("CBOR integer exceeds safe integer");
    return { value: Number(v), offset: offset + 8 };
  }
  throw new TypeError("Unsupported CBOR integer encoding");
}

function cborKeyId(key: unknown): string {
  if (typeof key === "string") return `s:${key}`;
  if (typeof key === "number") return `n:${key}`;
  throw new TypeError("Unsupported CBOR map key type");
}

function decodeCborValue(
  bytes: Uint8Array,
  start: number,
  depth: number,
  allowIndefMap: boolean,
): CborItem {
  if (depth > 8) throw new RangeError("CBOR nesting limit exceeded");
  const initial = bytes[start];
  if (initial === undefined) throw new RangeError("Truncated CBOR item");
  const major = initial >> 5;
  const additional = initial & 0x1f;
  let pos = start + 1;

  if (major === 6) throw new TypeError("Forbidden CBOR tag");
  if (additional === 31) {
    if (!allowIndefMap || major !== 5) throw new TypeError("Forbidden indefinite-length CBOR item");
    const entries = new Map<string | number, unknown>();
    const seen = new Set<string>();
    while (pos < bytes.byteLength && bytes[pos] !== 0xff) {
      if (entries.size >= 32) throw new RangeError("CBOR map entry limit exceeded");
      const k = decodeCborValue(bytes, pos, depth + 1, allowIndefMap);
      const id = cborKeyId(k.value);
      if (seen.has(id)) throw new TypeError("Duplicate CBOR map key");
      seen.add(id);
      const v = decodeCborValue(bytes, k.nextOffset, depth + 1, allowIndefMap);
      entries.set(k.value as string | number, v.value);
      pos = v.nextOffset;
    }
    if (bytes[pos] !== 0xff) throw new RangeError("Unterminated indefinite-length CBOR map");
    pos++;
    return { value: entries, raw: bytes.subarray(start, pos), nextOffset: pos };
  }

  if (major === 7) {
    if (additional === 20) return { value: false, raw: bytes.subarray(start, pos), nextOffset: pos };
    if (additional === 21) return { value: true, raw: bytes.subarray(start, pos), nextOffset: pos };
    if (additional === 22) return { value: null, raw: bytes.subarray(start, pos), nextOffset: pos };
    throw new TypeError("Unsupported CBOR simple value");
  }

  const arg = decodeCborUint(bytes, pos, additional);
  pos = arg.offset;

  switch (major) {
    case 0:
      return { value: arg.value, raw: bytes.subarray(start, pos), nextOffset: pos };
    case 1:
      return { value: -1 - arg.value, raw: bytes.subarray(start, pos), nextOffset: pos };
    case 2: {
      if (pos + arg.value > bytes.byteLength) throw new RangeError("Truncated CBOR byte string");
      const out = bytes.subarray(pos, pos + arg.value);
      pos += arg.value;
      return { value: out, raw: bytes.subarray(start, pos), nextOffset: pos };
    }
    case 3: {
      if (pos + arg.value > bytes.byteLength) throw new RangeError("Truncated CBOR text string");
      const out = textDecoder.decode(bytes.subarray(pos, pos + arg.value));
      pos += arg.value;
      return { value: out, raw: bytes.subarray(start, pos), nextOffset: pos };
    }
    case 4: {
      if (arg.value > 32) throw new RangeError("CBOR array limit exceeded");
      const items: CborItem[] = [];
      for (let i = 0; i < arg.value; i++) {
        const item = decodeCborValue(bytes, pos, depth + 1, allowIndefMap);
        items.push(item);
        pos = item.nextOffset;
      }
      return { value: items, raw: bytes.subarray(start, pos), nextOffset: pos };
    }
    case 5: {
      if (arg.value > 32) throw new RangeError("CBOR map entry limit exceeded");
      const entries = new Map<string | number, unknown>();
      const seen = new Set<string>();
      for (let i = 0; i < arg.value; i++) {
        const k = decodeCborValue(bytes, pos, depth + 1, allowIndefMap);
        const id = cborKeyId(k.value);
        if (seen.has(id)) throw new TypeError("Duplicate CBOR map key");
        seen.add(id);
        const v = decodeCborValue(bytes, k.nextOffset, depth + 1, allowIndefMap);
        entries.set(k.value as string | number, v.value);
        pos = v.nextOffset;
      }
      return { value: entries, raw: bytes.subarray(start, pos), nextOffset: pos };
    }
    default:
      throw new TypeError("Unsupported CBOR major type");
  }
}

function decodeCborExact(bytes: Uint8Array, allowIndefMap: boolean): CborItem {
  const item = decodeCborValue(bytes, 0, 1, allowIndefMap);
  if (item.nextOffset !== bytes.byteLength) throw new TypeError("Trailing CBOR bytes");
  return item;
}

// ---- Minimal strict ASN.1 DER X.509 parser & P-384 chain verifier ----

interface DerNode {
  tag: number;
  start: number;
  contentStart: number;
  end: number;
}

interface ParsedX509Cert {
  raw: Uint8Array;
  tbsRaw: Uint8Array;
  sigAlgOid: string;
  sigBytesP1363: Uint8Array<ArrayBuffer>;
  issuerRaw: Uint8Array;
  subjectRaw: Uint8Array;
  spkiRaw: Uint8Array<ArrayBuffer>;
  notBeforeMs: number;
  notAfterMs: number;
  isCA: boolean;
  digitalSignature: boolean;
  keyCertSign: boolean;
  pathLenConstraint?: number;
  curveOid: string;
}

function readDerNode(bytes: Uint8Array, start: number, limit = bytes.byteLength): DerNode {
  if (start >= limit) throw new RangeError("Unexpected end of DER data");
  const tag = bytes[start]!;
  if ((tag & 0x1f) === 0x1f) throw new TypeError("Unsupported multi-byte ASN.1 tag");
  if (start + 1 >= limit) throw new RangeError("Truncated DER length");
  const lenByte = bytes[start + 1]!;
  let contentStart = start + 2;
  let length: number;
  if (lenByte === 0x80) throw new TypeError("Indefinite DER lengths are forbidden");
  if ((lenByte & 0x80) === 0) {
    length = lenByte;
  } else {
    const octets = lenByte & 0x7f;
    if (octets === 0 || octets > 4 || start + 2 + octets > limit) {
      throw new RangeError("Invalid DER length encoding");
    }
    if (bytes[start + 2] === 0) throw new TypeError("Non-canonical DER length");
    length = 0;
    for (let i = 0; i < octets; i++) length = (length << 8) | bytes[start + 2 + i]!;
    if (length < 128) throw new TypeError("Non-canonical long-form DER length");
    contentStart += octets;
  }
  const end = contentStart + length;
  if (end > limit) throw new RangeError("DER node exceeds enclosing buffer");
  return { tag, start, contentStart, end };
}

function readDerChildren(bytes: Uint8Array, parent: DerNode): DerNode[] {
  const children: DerNode[] = [];
  let pos = parent.contentStart;
  while (pos < parent.end) {
    const child = readDerNode(bytes, pos, parent.end);
    children.push(child);
    pos = child.end;
  }
  return children;
}

function decodeOid(bytes: Uint8Array, node: DerNode): string {
  if (node.tag !== 0x06 || node.end <= node.contentStart) throw new TypeError("Invalid ASN.1 OID");
  const first = bytes[node.contentStart]!;
  const arcs = [Math.floor(first / 40), first % 40];
  let acc = 0;
  for (let i = node.contentStart + 1; i < node.end; i++) {
    const byte = bytes[i]!;
    acc = (acc << 7) | (byte & 0x7f);
    if ((byte & 0x80) === 0) {
      arcs.push(acc);
      acc = 0;
    }
  }
  return arcs.join(".");
}

function parseAsn1TimeMs(bytes: Uint8Array, node: DerNode): number {
  const text = textDecoder.decode(bytes.subarray(node.contentStart, node.end));
  if (node.tag === 0x17) {
    const m = /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(text);
    if (!m) throw new TypeError("Invalid X.509 UTCTime");
    const yy = Number(m[1]);
    const year = yy >= 50 ? 1900 + yy : 2000 + yy;
    return Date.UTC(year, Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  }
  if (node.tag === 0x18) {
    const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(text);
    if (!m) throw new TypeError("Invalid X.509 GeneralizedTime");
    return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  }
  throw new TypeError("Unsupported X.509 time tag");
}

function decodeEcSignatureP1363(bytes: Uint8Array, sigBitNode: DerNode, coordLen = 48): Uint8Array<ArrayBuffer> {
  if (sigBitNode.tag !== 0x03 || sigBitNode.end - sigBitNode.contentStart < 2 || bytes[sigBitNode.contentStart] !== 0) {
    throw new TypeError("Invalid X.509 signature BIT STRING");
  }
  const derSig = bytes.subarray(sigBitNode.contentStart + 1, sigBitNode.end);
  const seq = readDerNode(derSig, 0);
  if (seq.tag !== 0x30 || seq.end !== derSig.byteLength) throw new TypeError("Invalid ECDSA DER signature sequence");
  const ints = readDerChildren(derSig, seq);
  if (ints.length !== 2 || ints[0]!.tag !== 0x02 || ints[1]!.tag !== 0x02) {
    throw new TypeError("Expected two integers in ECDSA DER signature");
  }
  const out = new Uint8Array(coordLen * 2);
  for (let idx = 0; idx < 2; idx++) {
    let raw = derSig.subarray(ints[idx]!.contentStart, ints[idx]!.end);
    if (raw.byteLength === 0) throw new TypeError("Empty ECDSA coordinate");
    if (raw.byteLength === coordLen + 1 && raw[0] === 0) raw = raw.subarray(1);
    if (raw.byteLength > coordLen) throw new TypeError("ECDSA coordinate exceeds curve size");
    out.set(raw, idx * coordLen + (coordLen - raw.byteLength));
  }
  return out;
}

function parseNonNegativeDerInt(bytes: Uint8Array, node: DerNode): number {
  const raw = bytes.subarray(node.contentStart, node.end);
  if (raw.byteLength === 0 || (raw[0]! & 0x80) !== 0 || raw.byteLength > 4) {
    throw new TypeError("Invalid pathLenConstraint integer");
  }
  let value = 0;
  for (const byte of raw) value = (value << 8) | byte;
  if (value > 32) throw new RangeError("Unsupported pathLenConstraint");
  return value;
}

function parseX509Cert(der: Uint8Array): ParsedX509Cert {
  const root = readDerNode(der, 0);
  if (root.tag !== 0x30 || root.end !== der.byteLength) throw new TypeError("Invalid X.509 certificate outer sequence");
  const top = readDerChildren(der, root);
  if (top.length !== 3) throw new TypeError("Invalid X.509 certificate structure");

  const [tbsNode, outerAlgNode, sigBitNode] = top as [DerNode, DerNode, DerNode];
  if (tbsNode.tag !== 0x30 || outerAlgNode.tag !== 0x30) throw new TypeError("Invalid X.509 TBS or algorithm");
  const outerAlgChildren = readDerChildren(der, outerAlgNode);
  const sigAlgOid = outerAlgChildren[0] ? decodeOid(der, outerAlgChildren[0]) : "";
  if (sigAlgOid !== OID_ECDSA_SHA384 && sigAlgOid !== OID_ECDSA_SHA256) {
    throw new TypeError(`Unsupported X.509 signature algorithm ${sigAlgOid}`);
  }

  const tbsChildren = readDerChildren(der, tbsNode);
  let i = 0;
  if (tbsChildren[i]?.tag === 0xa0) i++; // optional [0] version
  if (i + 6 > tbsChildren.length) throw new TypeError("Truncated X.509 TBSCertificate");
  i++; // serialNumber
  const innerAlgNode = tbsChildren[i++]!;
  if (innerAlgNode.tag !== 0x30) throw new TypeError("Invalid X.509 inner signature algorithm");
  const innerAlgChildren = readDerChildren(der, innerAlgNode);
  const innerAlgOid = innerAlgChildren[0] ? decodeOid(der, innerAlgChildren[0]) : "";
  if (innerAlgOid !== sigAlgOid) throw new TypeError("Mismatched X.509 inner/outer signature algorithm");

  const issuerNode = tbsChildren[i++]!;
  const validityNode = tbsChildren[i++]!;
  const subjectNode = tbsChildren[i++]!;
  const spkiNode = tbsChildren[i++]!;
  if (validityNode.tag !== 0x30 || spkiNode.tag !== 0x30) throw new TypeError("Invalid X.509 validity or SPKI");

  const validityChildren = readDerChildren(der, validityNode);
  if (validityChildren.length !== 2) throw new TypeError("Invalid X.509 validity range");
  const notBeforeMs = parseAsn1TimeMs(der, validityChildren[0]!);
  const notAfterMs = parseAsn1TimeMs(der, validityChildren[1]!);

  const spkiChildren = readDerChildren(der, spkiNode);
  const spkiAlgNode = spkiChildren[0];
  if (!spkiAlgNode || spkiAlgNode.tag !== 0x30) throw new TypeError("Invalid X.509 SPKI algorithm");
  const spkiAlgParts = readDerChildren(der, spkiAlgNode);
  const keyOid = spkiAlgParts[0] ? decodeOid(der, spkiAlgParts[0]) : "";
  const curveOid = spkiAlgParts[1] ? decodeOid(der, spkiAlgParts[1]) : "";
  if (keyOid !== OID_EC_PUBLIC_KEY || curveOid !== OID_SECP384R1) {
    throw new TypeError("Expected P-384 EC public key certificate");
  }

  let isCA = false;
  let hasKeyUsage = false;
  let digitalSignature = false;
  let keyCertSign = false;
  let pathLenConstraint: number | undefined;
  const extWrapper = tbsChildren.slice(i).find((node) => node.tag === 0xa3);
  if (extWrapper) {
    const extSeq = readDerChildren(der, extWrapper)[0];
    if (!extSeq || extSeq.tag !== 0x30) throw new TypeError("Invalid X.509 extensions");
    for (const extNode of readDerChildren(der, extSeq)) {
      const parts = readDerChildren(der, extNode);
      const oid = parts[0] ? decodeOid(der, parts[0]) : "";
      const critical = parts.length === 3 && parts[1]?.tag === 0x01 && der[parts[1].contentStart] !== 0;
      if (critical && oid !== OID_BASIC_CONSTRAINTS && oid !== OID_KEY_USAGE) {
        throw new TypeError(`Unsupported critical X.509 extension ${oid}`);
      }
      const octNode = parts.find((part) => part.tag === 0x04);
      if (!octNode) continue;
      const extBytes = der.subarray(octNode.contentStart, octNode.end);
      if (oid === OID_BASIC_CONSTRAINTS) {
        const bcSeq = readDerNode(extBytes, 0);
        if (bcSeq.tag === 0x30) {
          const bcChildren = readDerChildren(extBytes, bcSeq);
          if (bcChildren[0]?.tag === 0x01) {
            isCA = extBytes[bcChildren[0].contentStart] !== 0;
          }
          const pathNode = bcChildren[1]?.tag === 0x02 ? bcChildren[1] : bcChildren[0]?.tag === 0x02 ? bcChildren[0] : undefined;
          if (pathNode) pathLenConstraint = parseNonNegativeDerInt(extBytes, pathNode);
        }
      } else if (oid === OID_KEY_USAGE) {
        const kuBits = readDerNode(extBytes, 0);
        if (kuBits.tag === 0x03 && kuBits.end - kuBits.contentStart >= 2) {
          hasKeyUsage = true;
          const flags = extBytes[kuBits.contentStart + 1] ?? 0;
          digitalSignature = (flags & 0x80) !== 0;
          keyCertSign = (flags & 0x04) !== 0;
        }
      }
    }
  }
  if (!hasKeyUsage) {
    digitalSignature = false;
    keyCertSign = false;
  }

  const spkiRaw = new Uint8Array(spkiNode.end - spkiNode.start);
  spkiRaw.set(der.subarray(spkiNode.start, spkiNode.end));

  return {
    raw: der,
    tbsRaw: der.subarray(tbsNode.start, tbsNode.end),
    sigAlgOid,
    sigBytesP1363: decodeEcSignatureP1363(der, sigBitNode, 48),
    issuerRaw: der.subarray(issuerNode.start, issuerNode.end),
    subjectRaw: der.subarray(subjectNode.start, subjectNode.end),
    spkiRaw,
    notBeforeMs,
    notAfterMs,
    isCA,
    digitalSignature,
    keyCertSign,
    ...(pathLenConstraint === undefined ? {} : { pathLenConstraint }),
    curveOid,
  };
}

async function verifyCertSignature(child: ParsedX509Cert, parent: ParsedX509Cert): Promise<boolean> {
  if (!bytesEqual(child.issuerRaw, parent.subjectRaw)) return false;
  const hash = child.sigAlgOid === OID_ECDSA_SHA384 ? "SHA-384" : "SHA-256";
  const key = await crypto.subtle.importKey("spki", parent.spkiRaw, { name: "ECDSA", namedCurve: "P-384" }, false, ["verify"]);
  const tbs = new Uint8Array(child.tbsRaw.byteLength);
  tbs.set(child.tbsRaw);
  return crypto.subtle.verify({ name: "ECDSA", hash }, key, child.sigBytesP1363, tbs);
}

async function authenticateNitroAttestation(
  attestationDocB64: string,
  options: NitroAttestationOptions,
) {
  if (options.expectedPcrs.some((pcr) => !HASH_384_HEX.test(pcr)) || !HASH_256_HEX.test(options.expectedUserDataHex)) {
    throw new TypeError("Invalid Nitro verification expectations");
  }
  let coseBytes: Uint8Array = readBase64Strict(attestationDocB64, "Nitro attestationDoc", MAX_ATTESTATION_BYTES);
  if (coseBytes[0] === 0xd2) coseBytes = coseBytes.subarray(1);

  const outer = decodeCborExact(coseBytes, false);
  if (!Array.isArray(outer.value) || outer.value.length !== 4) {
    throw new TypeError("Invalid COSE_Sign1 envelope");
  }
  const [protectedItem, unprotectedItem, payloadItem, signatureItem] = outer.value as [CborItem, CborItem, CborItem, CborItem];
  if (!(protectedItem.value instanceof Uint8Array)) throw new TypeError("Invalid COSE protected header");
  if (!(unprotectedItem.raw.byteLength === 1 && unprotectedItem.raw[0] === 0xa0)) {
    throw new TypeError("Expected empty COSE unprotected headers");
  }
  const protectedMap = decodeCborExact(protectedItem.value, false).value;
  if (!(protectedMap instanceof Map) || protectedMap.size !== 1 || protectedMap.get(1) !== -35) {
    throw new TypeError("Expected ES384 in COSE protected header");
  }
  if (!(payloadItem.value instanceof Uint8Array)) throw new TypeError("Invalid COSE payload");
  if (!(signatureItem.value instanceof Uint8Array) || signatureItem.value.byteLength !== 96) {
    throw new TypeError("Invalid ES384 signature encoding");
  }

  const payloadMap = decodeCborExact(payloadItem.value, true).value;
  if (!(payloadMap instanceof Map)) throw new TypeError("Invalid Nitro document payload");
  const moduleId = payloadMap.get("module_id");
  const digest = payloadMap.get("digest");
  const timestampMs = payloadMap.get("timestamp");
  const pcrs = payloadMap.get("pcrs");
  const leafDer = payloadMap.get("certificate");
  const caBundle = payloadMap.get("cabundle");
  const publicKey = payloadMap.get("public_key");
  const userData = payloadMap.get("user_data");
  const nonce = payloadMap.get("nonce");

  if (
    typeof moduleId !== "string" || !moduleId ||
    digest !== "SHA384" ||
    typeof timestampMs !== "number" || !Number.isSafeInteger(timestampMs) || timestampMs <= 0 ||
    !(pcrs instanceof Map) || pcrs.size < 3 ||
    !(leafDer instanceof Uint8Array) || leafDer.byteLength === 0 || leafDer.byteLength > 1024 ||
    !Array.isArray(caBundle) || caBundle.length === 0 || caBundle.length > 16 ||
    (publicKey !== undefined && publicKey !== null && (!(publicKey instanceof Uint8Array) || publicKey.byteLength > 0)) ||
    !(userData instanceof Uint8Array) || userData.byteLength > 1024 ||
    !(nonce instanceof Uint8Array) || nonce.byteLength !== 32
  ) {
    throw new TypeError("Unexpected Nitro document fields");
  }

  for (const [index, pcr] of pcrs.entries()) {
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index > 31 || !(pcr instanceof Uint8Array) || pcr.byteLength !== 48) {
      throw new TypeError("Invalid SHA384 PCR entry");
    }
  }
  const actualPcrs: string[] = [];
  for (let i = 0; i < 3; i++) {
    const raw = pcrs.get(i);
    if (!(raw instanceof Uint8Array) || raw.byteLength !== 48 || raw.every((b) => b === 0)) {
      throw new TypeError(`Missing or debug PCR${i}`);
    }
    const hex = bytesToHex(raw);
    if (hex !== options.expectedPcrs[i]) {
      throw new Error(`Nitro PCR${i} differs from trusted release`);
    }
    actualPcrs.push(hex);
  }

  const userDataHex = bytesToHex(userData);
  if (userDataHex !== options.expectedUserDataHex) {
    throw new Error("Nitro document does not bind this observation digest");
  }

  const trustedRootDer = parseRootCertPem(options.trustedRootPem ?? AWS_NITRO_ROOT_PEM);
  const trustedRoot = parseX509Cert(trustedRootDer);
  if (!trustedRoot.isCA || !trustedRoot.keyCertSign || !await verifyCertSignature(trustedRoot, trustedRoot)) {
    throw new Error("Trusted Nitro root certificate is invalid");
  }

  const leaf = parseX509Cert(leafDer);
  if (leaf.isCA || !leaf.digitalSignature) {
    throw new TypeError("Invalid Nitro signing leaf certificate");
  }

  const bundleCerts: ParsedX509Cert[] = [];
  for (let i = 0; i < caBundle.length; i++) {
    const entry = (caBundle[i] as CborItem).value;
    if (!(entry instanceof Uint8Array) || entry.byteLength === 0 || entry.byteLength > 1024) {
      throw new TypeError("Invalid Nitro CA certificate");
    }
    const cert = parseX509Cert(entry);
    if (!cert.isCA || !cert.keyCertSign) throw new TypeError("Nitro CA bundle entry cannot sign certificates");
    if (i === 0 && !bytesEqual(entry, trustedRootDer)) {
      throw new Error("Nitro root certificate differs from trusted root");
    }
    bundleCerts.push(cert);
  }

  // Walk from leaf up to trustedRoot across cabundle intermediates (matching Go's CertPool + pathlen).
  const chain: ParsedX509Cert[] = [leaf];
  const usedIntermediates = new Set<number>();
  let current = leaf;
  let reachedRoot = false;
  for (let hop = 0; hop <= bundleCerts.length; hop++) {
    if (timestampMs < current.notBeforeMs || timestampMs > current.notAfterMs) {
      throw new Error("Nitro signing certificate is outside its validity interval");
    }
    if (
      (trustedRoot.pathLenConstraint === undefined || hop <= trustedRoot.pathLenConstraint) &&
      await verifyCertSignature(current, trustedRoot)
    ) {
      if (timestampMs < trustedRoot.notBeforeMs || timestampMs > trustedRoot.notAfterMs) {
        throw new Error("Nitro root certificate is outside its validity interval");
      }
      chain.push(trustedRoot);
      reachedRoot = true;
      break;
    }
    let nextIndex = -1;
    for (let j = 1; j < bundleCerts.length; j++) {
      if (usedIntermediates.has(j)) continue;
      const candidate = bundleCerts[j]!;
      if (candidate.pathLenConstraint !== undefined && hop > candidate.pathLenConstraint) continue;
      if (await verifyCertSignature(current, candidate)) {
        nextIndex = j;
        break;
      }
    }
    if (nextIndex < 0) break;
    usedIntermediates.add(nextIndex);
    current = bundleCerts[nextIndex]!;
    chain.push(current);
  }
  if (!reachedRoot) {
    throw new Error("Nitro certificate chain does not terminate cleanly at the trusted root");
  }

  const sigStructure = encodeSigStructure(protectedItem.value, payloadItem.value);
  const leafKey = await crypto.subtle.importKey("spki", leaf.spkiRaw, { name: "ECDSA", namedCurve: "P-384" }, false, ["verify"]);
  const signature = new Uint8Array(signatureItem.value.byteLength);
  signature.set(signatureItem.value);
  const sigValid = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-384" }, leafKey, signature, sigStructure);
  if (!sigValid) throw new Error("Invalid Nitro COSE signature");

  const attestation: VerifiedNitroAttestation = {
    timestampMs,
    pcrs: [actualPcrs[0]!, actualPcrs[1]!, actualPcrs[2]!],
    userDataHex,
    nonceHex: bytesToHex(nonce),
    validFromMs: Math.max(...chain.map((cert) => cert.notBeforeMs)),
    validUntilMs: Math.min(...chain.map((cert) => cert.notAfterMs)),
  };
  return { attestation, chain, bundleCerts };
}

export async function verifyNitroAttestationDoc(attestationDocB64: string, options: NitroAttestationOptions) {
  return (await authenticateNitroAttestation(attestationDocB64, options)).attestation;
}

// The BB profile proves the four links in cabundle order. Authenticate the path
// with Web Crypto first, then require that exact path for the public inputs.
export async function verifyNitroProofAttestation(attestationDocB64: string, options: NitroAttestationOptions) {
  const { attestation, chain, bundleCerts } = await authenticateNitroAttestation(attestationDocB64, options);
  const ordered = chain.toReversed();
  const root = ordered[0];
  if (!root || ordered.length !== 5 || bundleCerts.length !== 4 ||
    bundleCerts.some((cert, index) => !bytesEqual(cert.raw, ordered[index]!.raw))) {
    throw new Error("The ZK profile requires the four authenticated certificate links in order.");
  }
  const certificates = ordered.map((cert): NitroProofCertificate => {
    const subject = readDerNode(cert.subjectRaw, 0);
    const name = cert.subjectRaw.subarray(subject.contentStart, subject.end);
    if (subject.tag !== 0x30 || subject.end !== cert.subjectRaw.length || name.length === 0 || name.length >= 192) {
      throw new Error("The certificate name is outside the ZK profile.");
    }
    const subjectInput = new Uint8Array(192);
    subjectInput.set(name);
    subjectInput[191] = name.length;
    const spki = readDerNode(cert.spkiRaw, 0);
    const keyBits = readDerChildren(cert.spkiRaw, spki)[1];
    if (!keyBits || keyBits.tag !== 0x03 || keyBits.end - keyBits.contentStart !== 98 ||
      cert.spkiRaw[keyBits.contentStart] !== 0 || cert.spkiRaw[keyBits.contentStart + 1] !== 4 ||
      cert.notBeforeMs < 0 || (cert.pathLenConstraint ?? 0) > 127) {
      throw new Error("The certificate key or validity is outside the ZK profile.");
    }
    return {
      subject: subjectInput,
      key: cert.spkiRaw.slice(keyBits.contentStart + 2, keyBits.end),
      notBeforeMs: cert.notBeforeMs,
      notAfterMs: cert.notAfterMs,
      pathLength: cert.pathLenConstraint,
    };
  });
  return { attestation, rootHash: await sha256Bytes(root.raw), certificates };
}

export function checkObservationTime(policy: FeedPolicy, header: PayloadHeader, observedAtMs: number): void {
  const maxDuration = policy.time.maxRequestDurationMs && policy.time.maxRequestDurationMs > 0
    ? Math.min(policy.time.maxRequestDurationMs, MAX_TIMEOUT_MS)
    : DEFAULT_TIMEOUT_MS;
  if (header.startedAtMs <= 0 || observedAtMs < header.startedAtMs || observedAtMs - header.startedAtMs > maxDuration) {
    throw new Error("Invalid observation time interval");
  }
  if (policy.time.mode === "fetch") {
    if (header.hasSourceTime || header.sourceTimestampMs !== null) {
      throw new Error("Fetch policy must not carry a source timestamp");
    }
    return;
  }
  if (!header.hasSourceTime || header.sourceTimestampMs === null || header.sourceTimestampMs <= 0) {
    throw new Error("Event policy requires a source timestamp");
  }
  const source = header.sourceTimestampMs;
  const skew = policy.time.maxClockSkewMs ?? 0;
  if (source > observedAtMs && source - observedAtMs > skew) {
    throw new Error("Source timestamp exceeds allowed clock skew");
  }
  if (policy.time.maxSourceAgeMs !== undefined && observedAtMs > source && observedAtMs - source > policy.time.maxSourceAgeMs) {
    throw new Error("Source timestamp exceeds maxSourceAgeMs");
  }
}

export function checkLiveFreshness(
  policy: FeedPolicy,
  header: PayloadHeader,
  att: Pick<VerifiedNitroAttestation, "timestampMs" | "validFromMs" | "validUntilMs">,
  options: { nowMs: number; maxAgeMs: number; maxSkewMs: number },
): void {
  const { nowMs, maxAgeMs, maxSkewMs } = options;
  if (
    !Number.isSafeInteger(nowMs) || nowMs <= 0 ||
    !Number.isSafeInteger(maxAgeMs) || maxAgeMs <= 0 ||
    !Number.isSafeInteger(maxSkewMs) || maxSkewMs < 0
  ) {
    throw new Error("Live checks require a valid clock and positive maxAgeMs");
  }
  if (nowMs < att.validFromMs || nowMs > att.validUntilMs) {
    throw new Error("Nitro signing chain is outside its validity interval");
  }
  const skew = policy.time.maxClockSkewMs !== undefined
    ? Math.min(maxSkewMs, policy.time.maxClockSkewMs)
    : maxSkewMs;
  if (att.timestampMs > nowMs && att.timestampMs - nowMs > skew) {
    throw new Error("Signed observation time exceeds allowed future skew");
  }
  if (nowMs > att.timestampMs && nowMs - att.timestampMs > maxAgeMs) {
    throw new Error("Signed observation time is outside the live freshness window");
  }
  if (header.hasSourceTime && header.sourceTimestampMs !== null) {
    const source = header.sourceTimestampMs;
    const age = policy.time.maxSourceAgeMs !== undefined
      ? Math.min(maxAgeMs, policy.time.maxSourceAgeMs)
      : maxAgeMs;
    for (const clock of [nowMs, att.timestampMs]) {
      if (source > clock && source - clock > skew) {
        throw new Error("Source event time exceeds live future skew");
      }
      if (clock > source && clock - source > age) {
        throw new Error("Source event time is outside the live freshness window");
      }
    }
  }
}

export function parseNitroTrustEnv(env: {
  NITRO_ROOT_PEM?: string | undefined;
  NITRO_EXPECTED_PCRS?: string | undefined;
  TRUSTED_CA_HASHES?: string | undefined;
}): NitroTrustConfig {
  const rootPem = env.NITRO_ROOT_PEM?.trim() || undefined;
  if (rootPem) parseRootCertPem(rootPem);

  const pcrRaw = env.NITRO_EXPECTED_PCRS?.trim();
  let expectedPcrs: readonly [string, string, string] = [
    BUNDLED_MEASUREMENTS.Measurements.PCR0,
    BUNDLED_MEASUREMENTS.Measurements.PCR1,
    BUNDLED_MEASUREMENTS.Measurements.PCR2,
  ];
  if (pcrRaw) {
    const parts = pcrRaw.split(",").map((item) => item.trim().toLowerCase());
    if (parts.length !== 3 || parts.some((item) => !HASH_384_HEX.test(item))) {
      throw new TypeError("NITRO_EXPECTED_PCRS must contain 3 comma-separated 96-hex SHA-384 digests");
    }
    expectedPcrs = [parts[0]!, parts[1]!, parts[2]!];
  }

  const caRaw = env.TRUSTED_CA_HASHES?.trim();
  let trustedCaHashes: string[] | undefined;
  if (caRaw) {
    trustedCaHashes = caRaw.split(",").map((item) => item.trim().toLowerCase()).filter(Boolean);
    if (!trustedCaHashes.length || trustedCaHashes.some((item) => !HASH_256_HEX.test(item))) {
      throw new TypeError("TRUSTED_CA_HASHES must contain comma-separated 64-hex SHA-256 digests");
    }
  }

  return {
    expectedPcrs,
    ...(rootPem ? { rootPem } : {}),
    ...(trustedCaHashes ? { trustedCaHashes } : {}),
  };
}

export function nitroPayloadDigest(canonicalPayloadB64: string): Promise<string> {
  return sha256Hex("nanofetch:observe:v2", readBase64Strict(canonicalPayloadB64, "canonicalPayload", 128 << 10));
}
