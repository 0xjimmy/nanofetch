import { VARIANT_CONFIG } from "../../../../src/config/variant.generated.ts";
import {
  checkCaWindow,
  parseProof,
  publicFields,
  observationStatement,
  base64Bytes,
  hexBytes,
} from "../../../../src/protocol/statement.ts";
import { checkObservationTime, checkLiveFreshness } from "../../../../src/protocol/nitro.ts";
import type { FeedPolicy, ProverObserveEnvelope, VerifyResponse } from "../../../../src/types.ts";
import { VK_SHA256 } from "./trust.generated.ts";
import { bytesToHex } from "../../../../src/protocol/policy.ts";

export interface BrowserVerifyRequest {
  policy: FeedPolicy;
  evidence: ProverObserveEnvelope;
  expectedChallenge: string;
  expectedPolicyHash?: string | undefined;
  expectedCaHash?: string | undefined;
  challengeSource?: "client" | "archive" | undefined;
}

export interface BrowserVerifyResponse extends VerifyResponse {
  verifiedIn: "browser-wasm";
  durationMs: number;
  challengeSource: "client" | "archive";
}

interface GoRuntime {
  importObject: WebAssembly.Imports;
  run(instance: WebAssembly.Instance): Promise<void>;
}
declare global {
  var Go: new () => GoRuntime;
  function loadNanoFetchKey(key: Uint8Array, pin: Uint8Array): boolean;
  function verifyNanoFetchProof(proof: Uint8Array, digest: Uint8Array): boolean;
}
let ready: Promise<void> | undefined;
async function initialize() {
  const pin = VARIANT_CONFIG.proofRelease.manifestSha256;
  hexBytes(pin, 32);
  const res = await fetch("/proof/manifest.json");
  if (!res.ok) throw new Error("Verifier manifest unavailable.");
  const raw = await res.arrayBuffer();
  if (raw.byteLength > 65536 || bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", raw))) !== pin)
    throw new Error("Verifier manifest digest mismatch.");
  const manifest = JSON.parse(new TextDecoder().decode(raw)) as { sha256: Record<string, string> };
  if (manifest.sha256["observation.vk"] !== VK_SHA256) throw new Error("Verification key digest mismatch.");
  async function asset(name: string): Promise<ArrayBuffer> {
    const pin = hexBytes(manifest.sha256[name] ?? "", 32);
    const integrity = "sha256-" + btoa(String.fromCharCode(...pin));
    const response = await fetch("/proof/" + name, { integrity });
    if (!response.ok) throw new Error("Verifier asset unavailable.");
    return response.arrayBuffer();
  }
  const [runtime, wasm, key] = await Promise.all([
    asset("wasm_exec.js"),
    asset("verify.wasm"),
    asset("compact.key"),
  ]);
  const moduleUrl = URL.createObjectURL(new Blob([runtime], { type: "text/javascript" }));
  try {
    await import(/* @vite-ignore */ moduleUrl);
  } finally {
    URL.revokeObjectURL(moduleUrl);
  }
  const go = new Go();
  const module = await WebAssembly.instantiate(wasm, go.importObject);
  void go.run(module.instance);
  const keyPin = hexBytes(manifest.sha256["compact.key"] ?? "", 32);
  if (!loadNanoFetchKey(new Uint8Array(key), keyPin)) throw new Error("Verification key digest mismatch.");
  performance.mark("nanofetch-verifier-ready");
}
async function verify(proof: Uint8Array, digest: Uint8Array) {
  ready ??= initialize().catch((err: unknown) => {
    ready = undefined;
    throw err;
  });
  await ready;
  return verifyNanoFetchProof(proof, digest);
}
export async function verifyObservationLocally(
  request: BrowserVerifyRequest,
  check = verify,
): Promise<BrowserVerifyResponse> {
  const started = performance.now(),
    challengeSource = request.challengeSource ?? "archive";
  const timing = () => ({
    verifiedIn: "browser-wasm" as const,
    challengeSource,
    durationMs: Math.round(performance.now() - started),
  });
  try {
    const e = parseProof(request.evidence),
      fields = publicFields(e);
    const ca = request.expectedCaHash ?? VARIANT_CONFIG.trustedCaHashes[0];
    if (
      !ca ||
      !VARIANT_CONFIG.trustedCaHashes.some((pin) => pin === ca) ||
      fields.challenge !== request.expectedChallenge
    )
      throw new Error("Unexpected CA or challenge.");
    const { digest, decoded } = await observationStatement(e, request.policy, ca);
    if (request.expectedPolicyHash && request.expectedPolicyHash !== decoded.header.policyHash)
      throw new Error("Unexpected feed policy.");
    checkCaWindow(
      ca,
      fields.startedAtMs,
      fields.timestampMs,
      challengeSource === "client" ? Date.now() : undefined,
    );
    checkObservationTime(request.policy, decoded.header, fields.timestampMs);
    if (challengeSource === "client")
      checkLiveFreshness(request.policy, decoded.header, fields, {
        nowMs: Date.now(),
        maxAgeMs: 360000,
        maxSkewMs: 5000,
      });
    if (!(await check(base64Bytes(e.proof, 384), digest))) throw new Error("Invalid observation proof.");
    return {
      ...timing(),
      ok: true,
      decoded,
      checks: [{ name: "nitro_proof", ok: true, detail: "The proof authenticates the observation." }],
    };
  } catch (error) {
    return {
      ...timing(),
      ok: false,
      checks: [],
      error: error instanceof Error ? error.message : "Verification failed.",
    };
  }
}
