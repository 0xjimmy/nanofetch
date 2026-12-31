import { computeKeyHash, HYBRID, parseObservation, parseSession, parseStrictJson, type Hash, type Policy } from "@nanofetch/sdk";
import { concatHex, sha256, stringToHex, toHex } from "viem";
import { hash, readBoundedBytes, record, timestamp } from "../routes/api/validation.ts";
import type { GatewayConfig, PoolConfig, WorkerEnv } from "./config.ts";

export type Host = { replicaId: string; bootGeneration: number };
export type Generation = Host & { sessionGeneration: number };
export type Selector = Generation & { keyHash: Hash };
export type Attempt = { jobId: string; market: PoolConfig["market"]; manifestDigest: Hash };
export type Work = { policy: Policy; policyHash: Hash };
export type Inventory = Host & { keys: {
  sessionGeneration: number; keyHash: Hash; issuedAtMs: number; expiresAtMs: number;
  state: "active" | "pending" | "retiring";
}[] };

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid pool response.");
}

function fields(data: unknown, names: string): asserts data is Record<string, unknown> {
  const keys = names.split(" ");
  requireValid(record(data) && Object.keys(data).length === keys.length && keys.every(k => Object.hasOwn(data, k)));
}

export class LostAdmission extends Error {}

function endpoint(base: string, token: string | undefined) {
  const url = new URL(base);
  requireValid(url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash &&
    token && /^[!-~]{1,1024}$/.test(token));
  return async (path: string, deadline: number, body?: object, ticket?: string) => {
    const remaining = deadline - Date.now();
    requireValid(remaining > 0);
    const response = await fetch(base.replace(/\/$/, "") + path, {
      method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(remaining),
      headers: {
        Authorization: "Bearer " + token, Accept: "application/json", "Cache-Control": "no-store",
        ...(body && { "Content-Type": "application/json" }), ...(ticket && { "X-Prover-Ticket": ticket }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
    if (response.status !== 200 || response.redirected ||
        !/^application\/json(?:;\s*charset=utf-8)?$/i.test(response.headers.get("Content-Type") ?? "")) {
      await response.body?.cancel();
      if (path === "/observe" && response.status === 409) throw new LostAdmission();
      throw new Error("Pool service unavailable.");
    }
    const data = parseStrictJson(await readBoundedBytes(response, path === "/observe" ? 140_000 : 16_384));
    requireValid(record(data) && data.ok === true && Date.now() < deadline);
    return data;
  };
}

export function sameBoot(a: Host, b: Host) {
  return a.replicaId === b.replicaId && a.bootGeneration === b.bootGeneration;
}

function matches(data: Record<string, unknown>, generation: Generation) {
  return data.replicaId === generation.replicaId && data.bootGeneration === generation.bootGeneration &&
    data.sessionGeneration === generation.sessionGeneration;
}

export function poolApi(env: WorkerEnv, config: GatewayConfig, pool: PoolConfig) {
  const proxy = endpoint(config.collectorUrl, env.NANOFETCH_COLLECTOR_TOKEN);
  const fleet = endpoint(pool.fleetUrl, env.NANOFETCH_FLEET_TOKEN);
  const { manifestDigest, releaseTag, caHash, ttlSeconds } = pool;

  async function inventory(deadline = Date.now() + 5000): Promise<Inventory> {
    const data = await proxy("/health", Math.min(deadline, Date.now() + 5000));
    fields(data, "ok ready protocolVersion replicaId bootGeneration enclaveCid releaseTag caHash activeJobs keys");
    requireValid(data.ready === true && data.protocolVersion === 2 && data.releaseTag === releaseTag && data.caHash === caHash &&
      typeof data.replicaId === "string" && /^[a-zA-Z0-9._-]{1,128}$/.test(data.replicaId) &&
      timestamp(data.enclaveCid) >= 4 && Array.isArray(data.keys) && data.keys.length <= 2);
    let jobs = 0;
    const keys = data.keys.map((slot): Inventory["keys"][number] => {
      fields(slot, "sessionGeneration keyHash issuedAtMs expiresAtMs state inFlight");
      const { state, inFlight } = slot;
      requireValid((state === "active" || state === "pending" || state === "retiring") &&
        typeof inFlight === "number" && Number.isSafeInteger(inFlight) && inFlight >= 0);
      jobs += inFlight;
      const issuedAtMs = timestamp(slot.issuedAtMs);
      const expiresAtMs = timestamp(slot.expiresAtMs);
      requireValid(issuedAtMs < expiresAtMs);
      return { sessionGeneration: timestamp(slot.sessionGeneration), keyHash: hash(slot.keyHash), issuedAtMs, expiresAtMs, state };
    });
    requireValid(jobs === data.activeJobs && new Set(keys.map(k => k.sessionGeneration)).size === keys.length &&
      new Set(keys.map(k => k.keyHash)).size === keys.length && keys.filter(k => k.state === "active").length <= 1);
    return { replicaId: data.replicaId, bootGeneration: timestamp(data.bootGeneration), keys };
  }

  async function boot(generation: Generation, deadline: number) {
    const data = await proxy("/observe", Math.min(deadline, Date.now() + 8000), { command: "boot", ...generation, ttlSeconds });
    fields(data, "ok replicaId bootGeneration sessionGeneration deploymentId keyHash publicKey publicKeys issuedAtMs expiresAtMs ttlSeconds bootUserData attestationDocument");
    const { deploymentId, keyHash, publicKey, publicKeys, issuedAtMs, expiresAtMs, attestationDocument } = data;
    const session = parseSession({ deploymentId, keyHash, publicKey, publicKeys, issuedAtMs, expiresAtMs });
    requireValid(matches(data, generation) && deploymentId === pool.deploymentId && session.publicKeys &&
      computeKeyHash("keyset-v1", HYBRID, session.publicKeys) === keyHash &&
      data.ttlSeconds === ttlSeconds && session.expiresAtMs - session.issuedAtMs === ttlSeconds * 1000 &&
      session.issuedAtMs <= Date.now() && session.expiresAtMs > Date.now() &&
      data.bootUserData === sha256(concatHex([stringToHex("nanofetch:boot:v1"), releaseTag, caHash, session.keyHash, toHex(ttlSeconds, { size: 4 })])) &&
      typeof attestationDocument === "string" && attestationDocument.length > 0 && attestationDocument.length <= 21848);
    const raw = atob(attestationDocument);
    requireValid(raw.length <= 16384 && btoa(raw) === attestationDocument);
    const evidenceDigest = sha256(Uint8Array.from(raw, c => c.charCodeAt(0)));
    return { session, evidenceDigest, attestationDocument };
  }

  return {
    inventory, boot,
    async command(command: "activate" | "retire", key: Selector) {
      const data = await proxy("/observe", Date.now() + 5000, { command, ...key });
      fields(data, "ok");
    },
    async collect(key: Selector, work: Work, jobId: string, attemptGeneration: number, deadline: number) {
      const { maxJsonDepth = 32, maxExpressionDepth = 32, maxSteps = 16384,
        maxPayloadBytes = 65536, maxArrayBytes = 1048576 } = config.limits;
      const programLimits = { maxJsonDepth, maxExpressionDepth, maxSteps, maxPayloadBytes, maxArrayBytes };
      const data = await proxy("/observe", deadline, { command: "collect", ...key, ...work, jobId, attemptGeneration, programLimits });
      fields(data, "ok replicaId bootGeneration sessionGeneration jobId attemptGeneration result");
      requireValid(matches(data, key) && data.jobId === jobId && data.attemptGeneration === attemptGeneration);
      const result = parseObservation(data.result);
      requireValid(result.keyHash === key.keyHash && result.signature?.length === 258 &&
        result.payload.length <= 2 + 2 * (config.limits.maxPayloadBytes ?? 65536));
      return result;
    },
    async fleet(command: "start" | "status" | "release", attempt: Attempt, deadline = Date.now() + 14000) {
      const { jobId, market, manifestDigest } = attempt;
      const data = await fleet("/", Math.min(deadline, Date.now() + 14000), { command, jobId, market, manifestDigest });
      fields(data, data.state === "running" ? "ok state ticket" : "ok state");
      const { state, ticket } = data;
      if (state === "running") {
        requireValid(typeof ticket === "string" && /^[!-~]{1,512}$/.test(ticket));
        return { state, ticket } as const;
      }
      requireValid(state === "pending" || state === "lost" || state === "released");
      return { state } as const;
    },
    async ready(ticket: string, deadline: number) {
      const data = await proxy("/prover/health", Math.min(deadline, Date.now() + 5000), undefined, ticket);
      fields(data, "ok ready manifestDigest keyLoaded busy");
      return data.ready === true && data.keyLoaded === true && data.busy === false && data.manifestDigest === manifestDigest;
    },
    async prove(jobId: string, sessionGeneration: number, ticket: string, evidence: Awaited<ReturnType<typeof boot>>, deadline: number) {
      const { session: { publicKey, publicKeys, keyHash }, attestationDocument, evidenceDigest } = evidence;
      const data = await proxy("/prover/prove", Math.min(deadline, Date.now() + 28000), {
        jobId, sessionGeneration, manifestDigest, evidenceDigest, releaseTag, caHash, keyHash, publicKey, publicKeys, ttlSeconds, attestationDocument,
      }, ticket);
      fields(data, "ok jobId manifestDigest session metrics");
      requireValid(data.jobId === jobId && data.manifestDigest === manifestDigest && record(data.metrics));
      return parseSession(data.session);
    },
  };
}
