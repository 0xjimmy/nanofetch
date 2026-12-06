import { bytesToHex, sha256 } from "viem/utils";
import type {
  DecodedOutputValue,
  FeedPolicy,
  ObservationDetail,
  ObserveGatewayRequest,
  ObserveGatewayResponse,
  ProverObserveEnvelope,
} from "../../../src/types.ts";

export type InspectorResult =
  | { source: "live"; observation: ObserveGatewayResponse; request: ObserveGatewayRequest; headers: Record<string, string> }
  | { source: "queued"; observation: ObservationDetail; request?: ObserveGatewayRequest }
  | { source: "archive"; observation: ObservationDetail; request?: ObserveGatewayRequest };

export function canonicalPayload(evidence: ProverObserveEnvelope) {
  return evidence.canonicalPayload || evidence.rawEvidence?.canonicalPayload;
}

export function archivedStartedAtMs(payload: string | undefined): number | undefined {
  if (!payload) return;
  try {
    const bytes = Uint8Array.from(atob(payload), (byte) => byte.charCodeAt(0));
    if (bytes.length < 181) return;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint16(0) !== 2 || view.getUint16(179) !== bytes.length - 181) return;
    const ms = view.getBigUint64(130);
    return ms <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(ms) : undefined;
  } catch {
    return;
  }
}

export function archivedCommitments(payload: string | undefined) {
  if (!payload) return {};
  try {
    const bytes = Uint8Array.from(atob(payload), (byte) => byte.charCodeAt(0));
    if (bytes.length < 181) return {};
    const view = new DataView(bytes.buffer);
    if (view.getUint16(0) !== 2 || view.getUint16(179) !== bytes.length - 181) return {};
    const domain = new TextEncoder().encode("nanofetch:observe:v2");
    const input = new Uint8Array(domain.length + bytes.length);
    input.set(domain);
    input.set(bytes, domain.length);
    return { challenge: bytesToHex(bytes.subarray(147, 179)).slice(2), observationDigest: sha256(input).slice(2) };
  } catch {
    return {};
  }
}

function scaledDisplay(raw: unknown, scale: number | undefined) {
  if (typeof raw !== "string" || !/^-?\d+$/.test(raw) || scale === undefined || !Number.isInteger(scale) || scale < 0 || scale > 38) return;
  if (scale === 0) return raw;
  const sign = raw.startsWith("-") ? "-" : "";
  const digits = raw.slice(sign.length).padStart(scale + 1, "0");
  return `${sign}${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

export function formatArchived(decoded: Record<string, unknown>, policy: FeedPolicy | undefined) {
  return Object.fromEntries(Object.entries(decoded).map(([name, raw]): [string, DecodedOutputValue] => {
    const field = policy?.output.find((item) => item.name === name);
    return [name, { raw, type: field?.type ?? "", scale: field?.scale, display: scaledDisplay(raw, field?.scale) }];
  }));
}
