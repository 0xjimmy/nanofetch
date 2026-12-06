import { execFile } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { access, chmod, constants, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type VerifierLambdaEvent = {
  rawPath?: string;
  requestContext?: { http?: { method?: string; path?: string } };
  headers?: Record<string, string | undefined>;
  body?: string;
  isBase64Encoded?: boolean;
};

export type VerifierLambdaResponse = {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
};

export interface VerifyRunnerInput {
  nitroProofBin: string;
  vkPath: string;
  vkSha256: string;
  measurementsPath: string;
  policyJson: string;
  caHash: string;
  challenge: string;
  evidenceJson: string;
  maxAgeMs: number;
  historical: boolean;
  caWindow: { activeFromMs: number; retireAtMs: number; distrustFromMs: number };
}

export type VerifyRunner = (
  input: VerifyRunnerInput,
) => Promise<{ ok: true; stdout: string } | { ok: false; timeout?: boolean; message: string }>;

const HEX_32 = /^[0-9a-f]{64}$/;
const MAX_BODY_BYTES = 4 * (1 << 20) + (128 << 10);

function jsonResponse(statusCode: number, body: unknown): VerifierLambdaResponse {
  return {
    statusCode,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    body: JSON.stringify(body),
  };
}

function getHeader(headers: VerifierLambdaEvent["headers"], name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function authorized(headers: VerifierLambdaEvent["headers"], token: string): boolean {
  const header = getHeader(headers, "authorization") ?? "";
  const supplied = Buffer.from(header);
  const expected = Buffer.from("Bearer " + token);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

async function runNativeVerify(
  input: VerifyRunnerInput,
): Promise<{ ok: true; stdout: string } | { ok: false; timeout?: boolean; message: string }> {
  const dir = await mkdtemp(join(tmpdir(), "nanofetch-verify-"));
  try {
    const policyPath = join(dir, "policy.json");
    await writeFile(policyPath, input.policyJson, { mode: 0o600 });
    // Ensure copied binaries have executable permissions if extracted from zip without +x
    await chmod(input.nitroProofBin, 0o755).catch(() => {});

    const args = [
      "verify",
      "--vk",
      input.vkPath,
      "--vk-sha256",
      input.vkSha256,
      "--measurements",
      input.measurementsPath,
      "--policy",
      policyPath,
      "--ca-hash",
      input.caHash,
      "--challenge",
      input.challenge,
      "--ca-active-from-ms",
      String(input.caWindow.activeFromMs),
      "--ca-retire-at-ms",
      String(input.caWindow.retireAtMs),
      "--ca-distrust-from-ms",
      String(input.caWindow.distrustFromMs),
      "--max-age-ms",
      String(input.maxAgeMs),
      "--max-skew-ms",
      "5000",
      ...(input.historical ? ["--historical"] : []),
    ];

    return await new Promise((resolve) => {
      const child = execFile(
        input.nitroProofBin,
        args,
        {
          timeout: 24_000,
          maxBuffer: 4 * 1024 * 1024,
          env: { ...process.env, HOME: tmpdir(), TMPDIR: dir },
        },
        (error, stdout, stderr) => {
          if (error) {
            const killed = Boolean((error as { killed?: boolean }).killed);
            resolve({ ok: false, timeout: killed, message: stderr?.trim() || error.message });
            return;
          }
          resolve({ ok: true, stdout });
        },
      );
      child.stdin?.end(input.evidenceJson);
    });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export function createVerifierLambda(config: {
  token: string;
  proofDir: string;
  measurementsPath: string;
  vkSha256: string;
  trustedCaHashes: string[];
  caWindows: Record<string, VerifyRunnerInput["caWindow"]>;
  maxAgeMs?: number;
  runner?: VerifyRunner;
  checkBinary?: (path: string) => Promise<boolean>;
}) {
  const token = config.token.trim();
  const trustedCa = new Set(config.trustedCaHashes.map((h) => h.trim()).filter((h) => HEX_32.test(h)));
  const maxAgeMs = config.maxAgeMs ?? 360_000;
  const runner = config.runner ?? runNativeVerify;
  const checkBinary =
    config.checkBinary ??
    (async (path: string) => {
      try {
        await access(path, constants.R_OK);
        return true;
      } catch {
        return false;
      }
    });

  const nitroProofBin = join(config.proofDir, "nitro-proof");
  const vkPath = join(config.proofDir, "observation.vk");

  return async (event: VerifierLambdaEvent): Promise<VerifierLambdaResponse> => {
    if (!token || !HEX_32.test(config.vkSha256)) {
      return jsonResponse(503, { ok: false, error: "verifier_not_configured" });
    }
    if (!authorized(event.headers, token)) {
      return jsonResponse(401, { ok: false, error: "verifier authorization required" });
    }

    const method = (event.requestContext?.http?.method ?? "").toUpperCase();
    const path = event.rawPath ?? event.requestContext?.http?.path ?? "";

    if (method === "GET" && path === "/health") {
      const [hasNitro, hasObsVk, hasMeas] = await Promise.all([
        checkBinary(nitroProofBin),
        checkBinary(vkPath),
        checkBinary(config.measurementsPath),
      ]);
      if (!hasNitro || !hasObsVk || !hasMeas) {
        return jsonResponse(503, { ok: false, error: "verifier release artifacts unavailable" });
      }
      return jsonResponse(200, { ok: true, mode: "aws-lambda", trustedCaCount: trustedCa.size });
    }

    if (method !== "POST" || path !== "/verify") {
      return jsonResponse(404, { ok: false, error: "not_found" });
    }

    const rawBody =
      event.body === undefined
        ? ""
        : event.isBase64Encoded
          ? Buffer.from(event.body, "base64").toString("utf8")
          : event.body;

    if (!rawBody || Buffer.byteLength(rawBody, "utf8") > MAX_BODY_BYTES) {
      return jsonResponse(400, { ok: false, error: "invalid or oversized verification request" });
    }

    let parsed: Record<string, unknown>;
    try {
      const value: unknown = JSON.parse(rawBody);
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        return jsonResponse(422, { ok: false, error: "invalid verification payload" });
      }
      parsed = value as Record<string, unknown>;
    } catch {
      return jsonResponse(422, { ok: false, error: "malformed JSON" });
    }

    const caHash = typeof parsed["caHash"] === "string" ? parsed["caHash"].trim() : "";
    const challenge = typeof parsed["challenge"] === "string" ? parsed["challenge"].trim() : "";
    const historical = parsed["historical"] === true;
    const customCa = parsed["customCa"] === true;
    const policy = parsed["policy"];
    const evidence = parsed["evidence"];

    if (!policy || typeof policy !== "object" || !evidence || typeof evidence !== "object") {
      return jsonResponse(422, { ok: false, error: "missing policy or evidence" });
    }
    if (!HEX_32.test(caHash)) {
      return jsonResponse(422, { ok: false, error: "untrusted CA hash" });
    }
    const pinnedWindow = config.caWindows[caHash];
    if (!customCa && (!trustedCa.has(caHash) || !pinnedWindow)) {
      return jsonResponse(422, { ok: false, error: "untrusted CA hash" });
    }
    const caWindow = pinnedWindow ?? { activeFromMs: 0, retireAtMs: 0, distrustFromMs: 0 };
    if (!HEX_32.test(challenge) || challenge === "0".repeat(64)) {
      return jsonResponse(422, { ok: false, error: "nonzero challenge required" });
    }

    const outcome = await runner({
      nitroProofBin,
      vkPath,
      vkSha256: config.vkSha256,
      measurementsPath: config.measurementsPath,
      policyJson: JSON.stringify(policy),
      caHash,
      challenge,
      evidenceJson: JSON.stringify(evidence),
      caWindow,
      maxAgeMs,
      historical,
    });

    if (!outcome.ok) {
      return jsonResponse(outcome.timeout ? 504 : 422, {
        ok: false,
        error: outcome.timeout ? "verifier timed out" : "proof verification failed",
      });
    }

    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      body: outcome.stdout,
    };
  };
}

export const handler = createVerifierLambda({
  token: process.env["NANOFETCH_VERIFIER_TOKEN"] ?? "",
  proofDir: process.env["NANOFETCH_PROOF_DIR"] ?? join(process.cwd(), "proof"),
  measurementsPath: process.env["NANOFETCH_MEASUREMENTS"] ?? join(process.cwd(), "measurements.json"),
  vkSha256: process.env["NANOFETCH_VK_SHA256"] ?? "",
  trustedCaHashes: (process.env["TRUSTED_CA_HASHES"] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  caWindows: JSON.parse(process.env["NANOFETCH_CA_WINDOWS"] || "{}"),
  maxAgeMs: Number(process.env["NANOFETCH_PROOF_MAX_AGE_MS"] || "360000"),
});
