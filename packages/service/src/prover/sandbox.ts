import {
  bytesToHex,
  findFeedByName,
  validateAndHashPolicy,
} from "../protocol/index.ts";
import type { ServiceStore } from "../store/interface.ts";
import type { FeedPolicy, ObserveFailure, ProverObserveEnvelope, ProverObserveRequest } from "../types.ts";
import type { ProverClient, ProverObserveOptions, ProverObserveResult } from "./client.ts";
import { PROFILE_ID, Proofs, ZK_EVIDENCE } from "./zk.ts";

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

  const selectOne = /^select_one\((.+)\)$/.exec(trimmed);
  if (selectOne) {
    const arr = evalSimplePath(root, selectOne[1]!, vars);
    if (!Array.isArray(arr) || arr.length !== 1) throw new Error(`select_one expected single-element array: ${selectOne[1]}`);
    return arr[0];
  }

  const findIdx = /^find_index\((.+),\s*\.([A-Za-z0-9_]+)\s*==\s*(?:"([^"]*)"|(-?\d+))\)$/.exec(trimmed);
  if (findIdx) {
    const arr = evalSimplePath(root, findIdx[1]!, vars);
    if (!Array.isArray(arr)) throw new Error(`find_index target is not an array: ${findIdx[1]}`);
    const field = findIdx[2]!;
    const strTarget = findIdx[3];
    const numTarget = findIdx[4] !== undefined ? Number(findIdx[4]) : undefined;
    const idx = arr.findIndex((item) => {
      if (!item || typeof item !== "object") return false;
      const val = (item as Record<string, unknown>)[field];
      return numTarget !== undefined ? val === numTarget : val === strTarget;
    });
    if (idx < 0) throw new Error(`No item matched .${field} == ${numTarget ?? JSON.stringify(strTarget)}`);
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

const sandboxMarker = encodeBase64(new TextEncoder().encode("SANDBOX".padEnd(384, ".")));

export async function createSandboxRuntime(options: { store: ServiceStore }): Promise<{
  prover: ProverClient;
  proofs: Proofs;
}> {
  const prover: ProverClient = {
    configured: true,
    async health() {
      return {
        ok: true,
        version: 2,
        activeJobs: 0,
        zkEnabled: true,
        profileId: PROFILE_ID,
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
        for (const field of policy.output) {
          const val = evalSimplePath(upstreamJson, field.expr ?? "$", vars);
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
        const obsPayload = joinChunks([
          uint64BE(startedAtMs),
          uint64BE(observedAtMs),
          new Uint8Array([hasSourceTime]),
          uint64BE(sourceTimestampMs),
          hexToBytes(challengeHex),
          uint16BE(packedResult.byteLength),
          packedResult,
        ]);
        const validFromMs = observedAtMs - 3_600_000;
        const validUntilMs = observedAtMs + 3_600_000;

        const envelope: ProverObserveEnvelope = {
          evidenceKind: ZK_EVIDENCE,
          profileId: PROFILE_ID,
          publicPayload: encodeBase64(obsPayload),
          chainValidFromMs: String(validFromMs),
          chainValidUntilMs: String(validUntilMs),
          proof: sandboxMarker,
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

  // This runtime is available only through the local sandbox entry point.
  const proofs = new Proofs(async ({ evidence }) => {
    if (evidence.proof !== sandboxMarker) throw new Error("Invalid sandbox response.");
  });
  return { prover, proofs };
}
