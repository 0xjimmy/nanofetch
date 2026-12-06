import type { FeedPolicy, PayloadHeader } from "../types.ts";
import { BUNDLED_MEASUREMENTS } from "./catalog.generated.ts";
export const DEFAULT_TIMEOUT_MS = 10_000;
export const MAX_TIMEOUT_MS = 30_000;

export interface NitroTrustConfig {
  expectedPcrs: readonly [string, string, string];
  trustedCaHashes?: readonly string[];
}

export function checkObservationTime(policy: FeedPolicy, header: PayloadHeader, observedAtMs: number): void {
  const maxDuration =
    policy.time.maxRequestDurationMs && policy.time.maxRequestDurationMs > 0
      ? Math.min(policy.time.maxRequestDurationMs, MAX_TIMEOUT_MS)
      : DEFAULT_TIMEOUT_MS;
  if (
    header.startedAtMs <= 0 ||
    observedAtMs < header.startedAtMs ||
    observedAtMs - header.startedAtMs > maxDuration
  ) {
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
  if (
    policy.time.maxSourceAgeMs !== undefined &&
    observedAtMs > source &&
    observedAtMs - source > policy.time.maxSourceAgeMs
  ) {
    throw new Error("Source timestamp exceeds maxSourceAgeMs");
  }
}

export function checkLiveFreshness(
  policy: FeedPolicy,
  header: PayloadHeader,
  att: { timestampMs: number; validFromMs: number; validUntilMs: number },
  options: { nowMs: number; maxAgeMs: number; maxSkewMs: number },
): void {
  const { nowMs, maxAgeMs, maxSkewMs } = options;
  if (
    !Number.isSafeInteger(nowMs) ||
    nowMs <= 0 ||
    !Number.isSafeInteger(maxAgeMs) ||
    maxAgeMs <= 0 ||
    !Number.isSafeInteger(maxSkewMs) ||
    maxSkewMs < 0
  ) {
    throw new Error("Live checks require a valid clock and positive maxAgeMs");
  }
  if (nowMs < att.validFromMs || nowMs > att.validUntilMs) {
    throw new Error("Nitro signing chain is outside its validity interval");
  }
  const skew = Math.min(maxSkewMs, policy.time.maxClockSkewMs ?? 0);
  if (att.timestampMs > nowMs && att.timestampMs - nowMs > skew) {
    throw new Error("Signed observation time exceeds allowed future skew");
  }
  if (nowMs > att.timestampMs && nowMs - att.timestampMs > maxAgeMs) {
    throw new Error("Signed observation time is outside the live freshness window");
  }
  if (header.hasSourceTime && header.sourceTimestampMs !== null) {
    const source = header.sourceTimestampMs;
    const age =
      policy.time.maxSourceAgeMs !== undefined ? Math.min(maxAgeMs, policy.time.maxSourceAgeMs) : maxAgeMs;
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

export function parseNitroTrustEnv(env: { TRUSTED_CA_HASHES?: string | undefined }): NitroTrustConfig {
  const expectedPcrs: readonly [string, string, string] = [
    BUNDLED_MEASUREMENTS.Measurements.PCR0,
    BUNDLED_MEASUREMENTS.Measurements.PCR1,
    BUNDLED_MEASUREMENTS.Measurements.PCR2,
  ];
  const caRaw = env.TRUSTED_CA_HASHES?.trim();
  let trustedCaHashes: string[] | undefined;
  if (caRaw) {
    trustedCaHashes = caRaw
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
    if (!trustedCaHashes.length || trustedCaHashes.some((item) => !/^[a-f0-9]{64}$/.test(item))) {
      throw new TypeError("TRUSTED_CA_HASHES must contain comma-separated 64-hex SHA-256 digests");
    }
  }

  return {
    expectedPcrs,
    ...(trustedCaHashes ? { trustedCaHashes } : {}),
  };
}
