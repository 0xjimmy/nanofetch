import { createECDH, createSign, generateKeyPairSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { VARIANT_CONFIG } from "../config/variant.generated.ts";
import {
  bytesToHex,
  findFeedByName,
  resolveRequestAndHash,
  sha256Bytes,
  sha256Hex,
  validateAndHashPolicy,
} from "../protocol/index.ts";
import type { ServiceStore } from "../store/interface.ts";
import type { FeedPolicy, ObserveFailure, ProverObserveEnvelope, ProverObserveRequest } from "../types.ts";
import type { ProverClient, ProverObserveOptions, ProverObserveResult } from "./client.ts";
import { BB_PROFILE, BbProofs, ZK_EVIDENCE } from "./zk.ts";

// Keep Node crypto imports used only if needed; avoid unused warnings
void createECDH;
void createSign;
void generateKeyPairSync;

const DEV_CA_HASH = VARIANT_CONFIG.trustedCaHashes[0] ?? "e356a5219f234da64b8589947e3a6f1ed9fc0906358c8d354d804bf3c0ff2f12";

function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function uint64BE(value: number): Uint8Array {
  const buf = new Uint8Array(8);
  new DataView(buf.buffer).setBigUint64(0, BigInt(value), false);
  return buf;
}

function uint16BE(value: number): Uint8Array {
  const buf = new Uint8Array(2);
  new DataView(buf.buffer).setUint16(0, value, false);
  return buf;
}

function hexToBytes(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex, "hex"));
}

function joinChunks(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((s, c) => s + c.byteLength, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

/**
 * Lightweight expression evaluator for local sandbox feed testing (no AWS Nitro hardware required).
 * Handles common NanoFetch expressions: $.a.b[0], dec(expr, scale), find_index/select_one, numeric/string literals.
 */
function evalSimplePath(root: unknown, expr: string, vars: Record<string, unknown>): unknown {
  const trimmed = expr.trim();
  if (/^"[^"]*"$/.test(trimmed)) return trimmed.slice(1, -1);
  if (/^-?\d+$/.test(trimmed)) return BigInt(trimmed);
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;

  const decMatch = /^dec\((.+),\s*(\d+)\)$/.exec(trimmed);
  if (decMatch) {
    const inner = evalSimplePath(root, decMatch[1]!, vars);
    const scale = Number(decMatch[2]);
    const text = String(inner).trim();
    const neg = text.startsWith("-");
    const clean = neg ? text.slice(1) : text;
    const [whole = "0", frac = ""] = clean.split(".");
    const padded = (frac + "0".repeat(scale)).slice(0, scale);
    const val = BigInt(whole + padded);
    return neg ? -val : val;
  }

  const findIdx = /^find_index\((.+),\s*\.([A-Za-z0-9_]+)\s*==\s*"([^"]*)"\)$/.exec(trimmed);
  if (findIdx) {
    const arr = evalSimplePath(root, findIdx[1]!, vars);
    if (!Array.isArray(arr)) throw new Error(`find_index target is not an array: ${findIdx[1]}`);
    const field = findIdx[2]!;
    const target = findIdx[3]!;
    const idx = arr.findIndex((item) => item && typeof item === "object" && (item as Record<string, unknown>)[field] === target);
    if (idx < 0) throw new Error(`No item matched .${field} == "${target}"`);
    return idx;
  }

  let current: unknown;
  let rest = trimmed;
  if (rest.startsWith("$")) {
    current = root;
    rest = rest.slice(1);
  } else {
    const varMatch = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(rest);
    if (!varMatch || !(varMatch[1]! in vars)) {
      throw new Error(`Unsupported sandbox expression: ${trimmed}`);
    }
    current = vars[varMatch[1]!];
    rest = rest.slice(varMatch[1]!.length);
  }

  while (rest.length > 0) {
    if (rest.startsWith(".")) {
      const seg = /^\.([A-Za-z0-9_]+)/.exec(rest);
      if (!seg) throw new Error(`Invalid path segment in ${trimmed}`);
      const key = seg[1]!;
      current = Array.isArray(current) && /^\d+$/.test(key)
        ? current[Number(key)]
        : (current as Record<string, unknown>)?.[key];
      rest = rest.slice(seg[0].length);
    } else if (rest.startsWith("[")) {
      const seg = /^\[([^\]]+)\]/.exec(rest);
      if (!seg) throw new Error(`Invalid bracket index in ${trimmed}`);
      const rawIdx = seg[1]!.trim();
      const idx = /^\d+$/.test(rawIdx) ? Number(rawIdx) : Number(evalSimplePath(root, rawIdx, vars));
      current = (current as unknown[])?.[idx];
      rest = rest.slice(seg[0].length);
    } else {
      throw new Error(`Unsupported token in sandbox expression: ${trimmed}`);
    }
  }
  return current;
}

function encodeScalarField(type: string, value: unknown): Uint8Array {
  if (type === "utf8") {
    const bytes = new TextEncoder().encode(String(value));
    return joinChunks([uint16BE(bytes.byteLength), bytes]);
  }
  if (type === "bool") {
    return new Uint8Array([value ? 1 : 0]);
  }
  const intMatch = /^([ui])(8|16|32|64|128)$/.exec(type);
  if (intMatch) {
    const signed = intMatch[1] === "i";
    const bits = Number(intMatch[2]);
    const byteLen = bits / 8;
    let n = typeof value === "bigint" ? value : BigInt(String(value));
    if (signed && n < 0n) n = (1n << BigInt(bits)) + n;
    const out = new Uint8Array(byteLen);
    for (let i = byteLen - 1; i >= 0; i--) {
      out[i] = Number(n & 0xffn);
      n >>= 8n;
    }
    return out;
  }
  throw new Error(`Unsupported sandbox output type: ${type}`);
}

export async function createSandboxRuntime(options: { store: ServiceStore }): Promise<{
  prover: ProverClient;
  proofs: BbProofs;
  seedSampleArchive: () => Promise<void>;
}> {
  const pins = {
    observationVkSha256: VARIANT_CONFIG.proofRelease.observationVkSha256,
    chainVkSha256: VARIANT_CONFIG.proofRelease.chainVkSha256,
  };

  // Load the real Nitro v2 fixture from packages/tee/verify/testdata/nitro-v2.json for archive demo replay.
  let rawFixture: { evidenceKind: "raw-nitro-v2"; canonicalPayload: string; attestationDoc: string } | undefined;
  try {
    const fixtureUrl = new URL("../../../tee/verify/testdata/nitro-v2.json", import.meta.url);
    rawFixture = JSON.parse(await readFile(fileURLToPath(fixtureUrl), "utf8"));
  } catch {
    rawFixture = undefined;
  }

  const prover: ProverClient = {
    configured: true,
    async health() {
      return {
        ok: true,
        version: 2,
        activeJobs: 0,
        zkEnabled: true,
        profileId: BB_PROFILE,
        supportedEvidenceKinds: [ZK_EVIDENCE],
        raw: { ok: true, sandbox: true, zkEnabled: true, proofBusy: false },
      };
    },
    async observe(req: ProverObserveRequest, opts?: ProverObserveOptions): Promise<ProverObserveResult> {
      const started = performance.now();
      const fail = (httpStatus: number, failure: ObserveFailure): ProverObserveResult => ({
        ok: false, httpStatus, failure, durationMs: Math.round(performance.now() - started),
      });

      try {
        let policy: FeedPolicy;
        if (req.policy) {
          policy = (await validateAndHashPolicy(req.policy)).policy;
        } else if (req.feed) {
          const entry = await findFeedByName(req.feed, options.store);
          if (!entry) return fail(400, { stage: "input", code: "policy_not_found", message: `Feed '${req.feed}' not found.` });
          policy = entry.policy;
        } else {
          return fail(400, { stage: "input", code: "invalid_request", message: "Supply a feed or inline policy." });
        }

        const { policyHash } = await validateAndHashPolicy(policy);
        const { requestHash } = await resolveRequestAndHash(policy);
        const startedAtMs = Date.now();

        const fetchHeaders = new Headers({ "User-Agent": "NanoFetch/2", "Accept-Encoding": "identity" });
        if (policy.request.headers) {
          for (const [k, v] of Object.entries(policy.request.headers)) {
            fetchHeaders.set(k, Array.isArray(v) ? v.join(", ") : v);
          }
        }
        const response = await fetch(policy.request.url, {
          method: policy.request.method,
          headers: fetchHeaders,
          ...(policy.request.body !== undefined ? { body: JSON.stringify(policy.request.body) } : {}),
          signal: opts?.signal ?? AbortSignal.timeout(10_000),
        });
        if (response.status !== 200) {
          return fail(502, {
            stage: "http",
            code: "upstream_status",
            message: `Upstream returned HTTP ${response.status}`,
            upstreamStatus: response.status,
          });
        }
        const upstreamJson: unknown = await response.json();
        const enclaveMs = Math.max(1, Math.round(performance.now() - started));
        await opts?.onStage?.({ name: "fetched", enclaveMs });

        const vars: Record<string, unknown> = {};
        if (policy.extract) {
          for (const [k, expr] of Object.entries(policy.extract)) {
            vars[k] = evalSimplePath(upstreamJson, expr, vars);
          }
        }
        const packedParts: Uint8Array[] = [];
        const decodedMap: Record<string, unknown> = {};
        for (const field of policy.output) {
          const val = evalSimplePath(upstreamJson, field.expr ?? "$", vars);
          decodedMap[field.name ?? "value"] = typeof val === "bigint" ? val.toString() : val;
          packedParts.push(encodeScalarField(field.type, val));
        }
        const packedResult = joinChunks(packedParts);
        const observedAtMs = Date.now();
        let hasSourceTime = 0;
        let sourceTimestampMs = 0;
        if (policy.time.mode === "event" && policy.time.sourceTimestampExpr) {
          hasSourceTime = 1;
          const rawTs = Number(evalSimplePath(upstreamJson, policy.time.sourceTimestampExpr, vars));
          sourceTimestampMs = policy.time.sourceTimestampUnit === "s" ? rawTs * 1000 : rawTs;
        }
        const challengeHex = req.challenge ?? bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
        const canonicalPayload = joinChunks([
          uint16BE(2),
          hexToBytes(policy.feedId),
          hexToBytes(policyHash),
          hexToBytes(requestHash),
          hexToBytes(DEV_CA_HASH),
          uint64BE(startedAtMs),
          new Uint8Array([hasSourceTime]),
          uint64BE(sourceTimestampMs),
          hexToBytes(challengeHex),
          uint16BE(packedResult.byteLength),
          packedResult,
        ]);

        const states = Array.from({ length: 5 }, (_, i) => String(i + 1).repeat(64));
        const obsPayload = joinChunks([
          uint64BE(observedAtMs),
          new Uint8Array([hasSourceTime]),
          uint64BE(sourceTimestampMs),
          hexToBytes(challengeHex),
          uint16BE(packedResult.byteLength),
          packedResult,
        ]);
        const resultDigest = bytesToHex(await sha256Bytes("nanofetch:result:v2", obsPayload));
        const validFromMs = observedAtMs - 3_600_000;
        const validUntilMs = observedAtMs + 3_600_000;

        const envelope: ProverObserveEnvelope = {
          evidenceKind: ZK_EVIDENCE,
          profileId: BB_PROFILE,
          protocolVersion: 2,
          observationVkSha256: pins.observationVkSha256,
          chainVkSha256: pins.chainVkSha256,
          policyHash,
          resultHash: resultDigest,
          leafBindingHash: states[4]!,
          observedAtMs,
          validFromMs,
          validUntilMs,
          observationPayload: encodeBase64(obsPayload),
          observationProof: encodeBase64(new Uint8Array([0x53, 0x41, 0x4e, 0x44])), // "SAND" sandbox stub
          chainLinks: states.slice(0, 4).map((state, idx) => ({
            inStateHash: state,
            outStateHash: states[idx + 1]!,
            isLeaf: idx === 3,
            validFromMs: idx === 3 ? validFromMs : 0,
            validUntilMs: idx === 3 ? validUntilMs : 0,
            cached: false,
            proof: encodeBase64(new Uint8Array([0x53, 0x41, 0x4e, idx])),
          })),
          rawEvidence: {
            evidenceKind: "raw-nitro-v2",
            canonicalPayload: encodeBase64(canonicalPayload),
            attestationDoc: encodeBase64(new Uint8Array([0x53, 0x41, 0x4e, 0x44])),
          },
          observation: {
            verified: true,
            sandbox: true,
            feed: policy.name,
            observedAtMs,
            decoded: decodedMap,
          },
        };
        const totalMs = Math.max(enclaveMs + 1, Math.round(performance.now() - started));
        return {
          ok: true,
          envelope,
          durationMs: totalMs,
          stages: { enclaveMs, proofMs: Math.max(1, totalMs - enclaveMs) },
        };
      } catch (error) {
        return fail(502, {
          stage: "sandbox",
          code: "sandbox_fetch_failed",
          message: error instanceof Error ? error.message : "Sandbox observation failed.",
        });
      }
    },
  };

  // Sandbox proof verifier accepts sandbox-tagged synthetic envelopes locally without calling AWS or bb.
  const proofs = new BbProofs(
    pins,
    async () => {},
    async () => ({ ok: true }),
  );

  async function seedSampleArchive() {
    if (!rawFixture) return;
    const entry = await findFeedByName("hyperliquid-perp-btc-mark", options.store);
    if (!entry) return;
    const states = Array.from({ length: 5 }, (_, i) => String(i + 1).repeat(64));
    const observedAtMs = 1796434290163;
    await options.store.saveObservation({
      observationId: "obs_sandbox_sample_btc_mark",
      feedName: entry.name,
      feedId: entry.feedId,
      policyHash: entry.policyHash,
      requestHash: entry.requestHash,
      caBundleHash: DEV_CA_HASH,
      observedAtMs,
      sourceTimestampMs: null,
      evidenceKind: ZK_EVIDENCE,
      profileId: BB_PROFILE,
      protocolVersion: 2,
      decoded: { coin: "BTC", markPrice: "4407800000000" },
      receipt: { protocol: "api-key", status: "quota_used" },
      createdAtMs: Date.now(),
      r2Key: "observations/obs_sandbox_sample_btc_mark.json",
      policy: entry.policy,
      evidence: {
        evidenceKind: ZK_EVIDENCE,
        profileId: BB_PROFILE,
        protocolVersion: 2,
        ...pins,
        policyHash: await sha256Hex("sandbox-sample"),
        resultHash: await sha256Hex("sandbox-result"),
        leafBindingHash: states[4]!,
        observedAtMs,
        validFromMs: 1796434200000,
        validUntilMs: 1796436000000,
        observationPayload: "AQ==",
        observationProof: "AQ==",
        chainLinks: states.slice(0, 4).map((state, i) => ({
          inStateHash: state,
          outStateHash: states[i + 1]!,
          isLeaf: i === 3,
          validFromMs: i === 3 ? 1796434200000 : 0,
          validUntilMs: i === 3 ? 1796436000000 : 0,
          cached: false,
          proof: "Ag==",
        })),
        rawEvidence: rawFixture,
        observation: { coin: "BTC", markPrice: "4407800000000" },
      },
    });
  }

  return { prover, proofs, seedSampleArchive };
}
