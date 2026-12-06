import { VARIANT_CONFIG } from "../config/variant.generated.ts";
import { bytesToHex, resolveRequestAndHash, sha256Bytes, validateAndHashPolicy } from "./policy.ts";
import { decodeCanonicalPayload } from "./payload.ts";
import type { FeedPolicy, ProverObserveEnvelope } from "../types.ts";
import { BUNDLED_MEASUREMENTS } from "./catalog.generated.ts";

export const PROFILE_ID = "nitro-direct-gnark-groth16-bn254-1";
export const ZK_EVIDENCE = "zk-nitro-v3";
export interface ProofEnvelope extends ProverObserveEnvelope {
  evidenceKind: typeof ZK_EVIDENCE;
  profileId: typeof PROFILE_ID;
  publicPayload: string;
  chainValidFromMs: string;
  chainValidUntilMs: string;
  proof: string;
}

export function hexBytes(hex: string, length: number) {
  if (hex.length !== length * 2 || !/^[0-9a-f]+$/.test(hex)) throw new Error("Invalid hexadecimal encoding.");
  return Uint8Array.from(hex.match(/../g)!, (part) => Number.parseInt(part, 16));
}
export function base64Bytes(value: unknown, max: number) {
  if (typeof value !== "string" || !value.length || value.length > 4 * Math.ceil(max / 3))
    throw new Error("Invalid byte length.");
  const decoded = atob(value);
  if (btoa(decoded) !== value || decoded.length > max) throw new Error("Invalid base64 encoding.");
  return Uint8Array.from(decoded, (x) => x.charCodeAt(0));
}
function time(value: unknown) {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,15}$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new Error("Invalid timestamp.");
  return Number(value);
}
function ms(bytes: Uint8Array, offset: number) {
  const n = Number(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(offset));
  if (!Number.isSafeInteger(n)) throw new Error("Timestamp exceeds the supported range.");
  return n;
}
export function publicFields(e: ProofEnvelope) {
  const bytes = base64Bytes(e.publicPayload, 262);
  if (bytes.length < 59 || new DataView(bytes.buffer).getUint16(57) !== bytes.length - 59)
    throw new Error("Invalid result size.");
  const startedAtMs = ms(bytes, 0),
    timestampMs = ms(bytes, 8),
    source = ms(bytes, 17);
  const validFromMs = time(e.chainValidFromMs),
    validUntilMs = time(e.chainValidUntilMs);
  const challenge = bytesToHex(bytes.subarray(25, 57));
  if (
    !startedAtMs ||
    startedAtMs > timestampMs ||
    timestampMs < validFromMs ||
    timestampMs > validUntilMs ||
    bytes[16] !== Number(source !== 0) ||
    /^0+$/.test(challenge)
  )
    throw new Error("Invalid public observation.");
  return { bytes, startedAtMs, timestampMs, validFromMs, validUntilMs, challenge };
}
export function parseProof(input: unknown): ProofEnvelope {
  if (
    input === null ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).length !== 6 ||
    !("evidenceKind" in input) ||
    input.evidenceKind !== ZK_EVIDENCE ||
    !("profileId" in input) ||
    input.profileId !== PROFILE_ID ||
    !("publicPayload" in input) ||
    typeof input.publicPayload !== "string" ||
    !("proof" in input) ||
    typeof input.proof !== "string" ||
    !("chainValidFromMs" in input) ||
    typeof input.chainValidFromMs !== "string" ||
    !("chainValidUntilMs" in input) ||
    typeof input.chainValidUntilMs !== "string"
  )
    throw new Error("Invalid proof envelope.");
  const e = {
    evidenceKind: ZK_EVIDENCE,
    profileId: PROFILE_ID,
    publicPayload: input.publicPayload,
    proof: input.proof,
    chainValidFromMs: input.chainValidFromMs,
    chainValidUntilMs: input.chainValidUntilMs,
  } satisfies ProofEnvelope;
  publicFields(e);
  if (base64Bytes(e.proof, 384).length !== 384) throw new Error("Invalid proof size.");
  return e;
}
export async function observationStatement(e: ProofEnvelope, selected: FeedPolicy, ca: string) {
  const { bytes, validFromMs, validUntilMs } = publicFields(e);
  const { policy, policyHash } = await validateAndHashPolicy(selected);
  const { requestHash } = await resolveRequestAndHash(policy);
  const p = new Uint8Array(181 + bytes.length - 59);
  p[1] = 2;
  p.set(hexBytes(policy.feedId, 32), 2);
  p.set(hexBytes(policyHash, 32), 34);
  p.set(hexBytes(requestHash, 32), 66);
  p.set(hexBytes(ca, 32), 98);
  p.set(bytes.subarray(0, 8), 130);
  p.set(bytes.subarray(16), 138);
  const root = hexBytes("641a0321a3e244efe456463195d606317ed7cdcc3c1756e09893f3c68f79bb5b", 32);
  const { PCR0, PCR1, PCR2 } = BUNDLED_MEASUREMENTS.Measurements;
  const unified = await sha256Bytes(
    "nanofetch:policy:v2",
    p.subarray(0, 2),
    root,
    hexBytes(PCR0, 48),
    hexBytes(PCR1, 48),
    hexBytes(PCR2, 48),
    p.subarray(98, 130),
    p.subarray(34, 98),
  );
  const resultHash = await sha256Bytes("nanofetch:result:v3", bytes);
  const bounds = new Uint8Array(16);
  const view = new DataView(bounds.buffer);
  view.setBigUint64(0, BigInt(validFromMs));
  view.setBigUint64(8, BigInt(validUntilMs));
  const digest = await sha256Bytes("nanofetch:stmt:v3", unified, p.subarray(2, 34), resultHash, bounds);
  return { digest, decoded: await decodeCanonicalPayload(p, policy.output) };
}

export function checkCaWindow(hash: string, start: number, observed: number, now?: number) {
  const window = VARIANT_CONFIG.caWindows[hash];
  if (!window || start < window.activeFromMs || (now !== undefined && now < window.activeFromMs))
    throw new Error("Outside the CA trust interval.");
  for (const end of [window.retireAtMs, window.distrustFromMs]) {
    if (end && (observed >= end || (now !== undefined && now >= end)))
      throw new Error("Outside the CA trust interval.");
  }
}
