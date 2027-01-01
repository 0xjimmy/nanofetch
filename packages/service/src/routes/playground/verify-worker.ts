import {
  BLS, ML_DSA, HYBRID, GNARK, createPolicyVerifier, createVerifierTrust, parseObservation, parsePolicy, parseSession, parseStrictJson,
} from "@nanofetch/sdk";
import { isHash, isHex } from "viem";

export type VerifyPayload = {
  id: number | string;
  manifest: unknown;
  pins: unknown;
  policy: unknown;
  session: unknown;
  observation: unknown;
  suite: "bls" | "ml" | "both";
  mode: "live" | "history";
  observedAfterMs?: number;
  maxAgeMs?: number;
  maxFutureSkewMs?: number;
  nowMs?: number;
};

function input(value: unknown) {
  if (typeof value !== "string") return value;
  if (value.length > 140_000) throw new Error("JSON input is too long.");
  return parseStrictJson(value);
}

export async function verifyInWorkerPayload(payload: VerifyPayload) {
  const start = performance.now();
  const id = payload?.id;
  try {
    const { mode, nowMs = Date.now(), maxAgeMs = 60_000, maxFutureSkewMs = 1_000 } = payload;
    if (mode !== "live" && mode !== "history") throw new Error("Select live or history.");
    const { suite } = payload;
    if (suite !== "bls" && suite !== "ml" && suite !== "both") throw new Error("Select a signature suite.");
    const options = { sigSuite: suite === "both" ? HYBRID : suite === "bls" ? BLS : ML_DSA, proofScheme: GNARK } as const;
    const pins = input(payload.pins);
    if (!pins || typeof pins !== "object" ||
        !("manifestDigest" in pins && typeof pins.manifestDigest === "string" && isHash(pins.manifestDigest)) ||
        !("releaseAuthority" in pins && typeof pins.releaseAuthority === "string") ||
        !("compactKey" in pins && isHex(pins.compactKey))) throw new Error("Invalid verifier pins.");
    const { manifestDigest, releaseAuthority, compactKey } = pins;
    const trust = createVerifierTrust(input(payload.manifest), { manifestDigest, releaseAuthority, compactKey });
    const verifier = await createPolicyVerifier(parsePolicy(payload.policy), trust);
    const session = parseSession(input(payload.session));
    const observation = parseObservation(input(payload.observation));
    const result = mode === "history" ? verifier.verifyHistory(observation, session, options)
      : verifier.verifyLive(observation, session, {
        observedAfterMs: payload.observedAfterMs ?? nowMs - maxAgeMs, maxLiveAgeMs: maxAgeMs, maxFutureSkewMs, nowMs,
      }, options);
    if (!result.ok) return { id, ok: false, error: result.error } as const;
    return { id, ok: true, decoded: result.values, observedAtMs: observation.observedAtMs,
      keyHash: observation.keyHash, durationMs: performance.now() - start } as const;
  } catch (error) {
    return { id, ok: false, error: error instanceof Error ? error.message : "Verification failed." } as const;
  }
}

if (typeof self !== "undefined" && typeof document === "undefined") {
  self.addEventListener("message", async ({ data }: MessageEvent<VerifyPayload>) => {
    self.postMessage(await verifyInWorkerPayload(data));
  });
}
