import type { DurableObjectState } from "@cloudflare/workers-types";
import {
  canonicalJson, hashPolicy, parseObservation, parsePolicy, parseSession, parseStrictJson, PolicyError,
  type Hash, type HealthResponse, type ObservationResult, type Policy, type SessionRecord,
} from "@nanofetch/sdk";
import { error, InvalidRequest, PayloadTooLarge, readBoundedBytes, readJson, record, timestamp } from "../routes/api/validation.ts";
import { createArchive, workKey } from "./archive.ts";
import { readGatewayConfig, type GatewayConfig, type WorkerEnv } from "./config.ts";
import { verifyCollectedObservation } from "./verifier.ts";

type Work = { policy: Policy; policyHash: Hash };
type Collected = { result: ObservationResult; session: SessionRecord };
type Failure = { status: number; code: string; message: string };
const unavailable = { status: 502, code: "COLLECTOR_UNAVAILABLE", message: "The observation collector is unavailable." };
const unconfigured = () => error(503, "COLLECTOR_UNAVAILABLE", "No observation collector is configured for this gateway.");
const timeout = () => error(504, "DEADLINE_EXCEEDED", "No observation met the cutoff before the deadline.");

export function admission(config: GatewayConfig, { policy, policyHash }: Work) {
  if (config.approvedSources.length && !config.approvedSources.includes(policyHash)) {
    return error(403, "SOURCE_NOT_APPROVED", "Use an approved policy.");
  }
  const { limits } = config;
  const { transport, time } = policy;
  const utf8 = new TextEncoder();
  if (utf8.encode(canonicalJson(policy)).length > (limits.maxPolicyBytes ?? 65_536) ||
      utf8.encode(transport.body ?? "").length > (limits.maxPostBytes ?? 65_536) ||
      transport.maxHeaderBytes > (limits.maxHeaderBytes ?? 16_384) ||
      transport.maxBodyBytes > (limits.maxBodyBytes ?? 1_048_576) ||
      transport.timeoutMs > (limits.timeoutMs ?? 30_000) ||
      time.maxRequestDurationMs > (limits.maxRequestDurationMs ?? 30_000)) {
    return error(400, "INVALID_REQUEST", "The policy exceeds the gateway limits.");
  }
}

export function isLive(config: GatewayConfig, { result, session }: Collected, cutoff: number) {
  const now = Date.now();
  const age = now - result.observedAtMs;
  return !!session.registrationProof && result.keyHash === session.keyHash && session.issuedAtMs <= now && now < session.expiresAtMs &&
    result.observedAtMs > cutoff && age >= -config.maxFutureSkewMs && age <= config.maxLiveAgeSeconds * 1000 &&
    (result.payload.length - 2) / 2 <= (config.limits.maxPayloadBytes ?? 65_536);
}

function collectorHeaders(env: WorkerEnv) {
  const headers = new Headers({ Accept: "application/json" });
  if (env.NANOFETCH_COLLECTOR_TOKEN) headers.set("Authorization", "Bearer " + env.NANOFETCH_COLLECTOR_TOKEN);
  return headers;
}

async function probe(env: WorkerEnv, config: GatewayConfig): Promise<HealthResponse["collector"]> {
  if (!config.collectorUrl) return "unconfigured";
  try {
    const response = await fetch(config.collectorUrl.replace(/\/$/, "") + "/health", {
      headers: collectorHeaders(env), redirect: "manual", signal: AbortSignal.timeout(2000),
    });
    if (response.ok && response.headers.get("Content-Type")?.includes("application/json")) {
      const health = parseStrictJson(await readBoundedBytes(response, 16_384));
      return record(health) && health.ready !== false && health.ok !== false ? "ready" : "unavailable";
    }
    await response.body?.cancel();
    return response.ok ? "ready" : "unavailable";
  } catch {
    return "unavailable";
  }
}

async function observe(env: WorkerEnv, config: GatewayConfig, work: Work, timeoutMs: number,
  jobId: string, generation: number): Promise<Collected | Failure> {
  const headers = collectorHeaders(env);
  headers.set("Content-Type", "application/json");
  const response = await fetch(config.collectorUrl.replace(/\/$/, "") + "/observe", {
    method: "POST", headers, redirect: "manual", signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({ command: "collect", jobId, generation, ...work, limits: config.limits }),
  });
  if (response.status !== 200 || response.redirected) {
    await response.body?.cancel();
    return unavailable;
  }
  const data = parseStrictJson(await readBoundedBytes(response, 1_048_576));
  if (!record(data)) return unavailable;
  const result = parseObservation(data.result);
  if ((result.payload.length - 2) / 2 > (config.limits.maxPayloadBytes ?? 65_536)) {
    return { status: 502, code: "INVALID_PAYLOAD", message: "The payload exceeds the gateway limit." };
  }
  const session = data.session === undefined
    ? await (await createArchive(env.SERVICE_DB, env.EVIDENCE_BUCKET, config)).session(result.keyHash)
    : parseSession(data.session);
  if (!session) return { status: 502, code: "SESSION_NOT_FOUND", message: "The collector session is missing." };
  const check = await verifyCollectedObservation({ ...work, result, session });
  if (!check.ok) return { status: check.code === "VERIFIER_UNAVAILABLE" ? 503 : 502, code: check.code, message: check.message };
  return { result, session };
}

async function dispatch(env: WorkerEnv, config: GatewayConfig, work: Work, key: Uint8Array): Promise<Collected | Failure> {
  const db = env.SERVICE_DB;
  const timeoutMs = Math.min(work.policy.time.maxRequestDurationMs + 5000, config.deadlineSeconds * 1000);
  const jobId = key.toHex();
  const now = Date.now();
  const generation = await db.prepare(`INSERT INTO jobs (job_id, work_key, status, lease_until_ms, attempt_generation)
    VALUES (?, ?, 'running', ?, 1)
    ON CONFLICT(job_id) DO UPDATE SET status = 'running', lease_until_ms = excluded.lease_until_ms,
      attempt_generation = attempt_generation + 1
    WHERE lease_until_ms IS NULL OR lease_until_ms <= ? RETURNING attempt_generation`)
    .bind(jobId, key, now + timeoutMs + 5000, now).first<number>("attempt_generation");
  if (!generation) return { ...unavailable, status: 503 };

  const outcome = await observe(env, config, work, timeoutMs, jobId, generation).catch(() => unavailable);
  const finished = Date.now();
  const update = await db.prepare(`UPDATE jobs SET status = ?, lease_until_ms = NULL
    WHERE job_id = ? AND attempt_generation = ? AND status = 'running' AND lease_until_ms > ?`)
    .bind("result" in outcome ? "complete" : "failed", jobId, generation, finished).run();
  return update.meta.changes === 1 ? outcome : unavailable;
}

export class PoolCoordinator {
  private previews: number[] = [];
  private readonly pending = new Map<string, Promise<Collected | Failure>>();

  constructor(private readonly state: Pick<DurableObjectState, "waitUntil">, private readonly env: WorkerEnv) {}

  async fetch(request: Request) {
    const path = new URL(request.url).pathname;
    if (request.method === "POST" && path === "/preview") {
      const now = Date.now();
      this.previews = this.previews.filter(time => now - time < 60_000);
      if (this.previews.length >= 20) return new Response(null, { status: 429 });
      this.previews.push(now);
      return new Response(null, { status: 204 });
    }
    const config = readGatewayConfig(this.env.NANOFETCH_GATEWAY_CONFIG);
    if (request.method === "GET" && path === "/health") return Response.json({ collector: await probe(this.env, config) });
    if (request.method !== "POST" || path !== "/collect") return new Response(null, { status: 404 });
    if (!config.collectorUrl) return unconfigured();

    try {
      return await this.collect(request, config);
    } catch (cause) {
      if (cause instanceof InvalidRequest || cause instanceof PolicyError || cause instanceof PayloadTooLarge) {
        return error(400, "INVALID_REQUEST", "Invalid collection request.");
      }
      return error(503, unavailable.code, unavailable.message);
    }
  }

  private async collect(request: Request, config: GatewayConfig) {
    const body = await readJson(request, 80_000);
    if (!record(body)) return error(400, "INVALID_REQUEST", "Supply a collection request.");
    const policy = parsePolicy(body.policy);
    const policyHash = await hashPolicy(policy);
    if (body.policyHash !== policyHash) return error(400, "INVALID_REQUEST", "The policy hash does not match.");
    const work = { policy, policyHash };
    const denied = admission(config, work);
    if (denied) return denied;
    const cutoff = timestamp(body.cutoff);
    const deadline = Math.min(timestamp(body.deadlineMs), Date.now() + config.deadlineSeconds * 1000);
    const key = await workKey(config.deployment, policyHash);
    const id = key.toHex();
    while (Date.now() < deadline) {
      let pending = this.pending.get(id);
      if (!pending) {
        pending = dispatch(this.env, config, work, key)
          .catch(() => ({ ...unavailable, status: 503 }))
          .finally(() => this.pending.delete(id));
        this.pending.set(id, pending);
        this.state.waitUntil(pending);
      }
      // A buyer can time out without cancelling collection for the other waiters.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const remaining = Math.max(0, deadline - Date.now());
      const expired = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), remaining); });
      const outcome = await Promise.race([pending, expired]).finally(() => clearTimeout(timer));
      if (!outcome || Date.now() >= deadline) return timeout();
      if ("status" in outcome) return error(outcome.status, outcome.code, outcome.message);
      if (isLive(config, outcome, cutoff)) return Response.json(outcome);
      if (cutoff >= deadline) break;
      const delay = Math.min(deadline - Date.now(), Math.max(100, cutoff - Date.now()));
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
    }
    return timeout();
  }
}

export async function collect(env: WorkerEnv, config: GatewayConfig, work: Work, cutoff: number,
  deadlineMs: number): Promise<Collected | Response> {
  if (!config.collectorUrl) return unconfigured();
  const key = await workKey(config.deployment, work.policyHash);
  const coordinator = env.POOL_COORDINATOR.getByName(key.toHex());
  try {
    const response = await coordinator.fetch("https://pool/collect", {
      method: "POST", body: JSON.stringify({ ...work, cutoff, limits: config.limits, deadlineMs }),
    });
    const data: unknown = await response.json();
    if (!response.ok) return Response.json(data, { status: response.status });
    if (!record(data)) return error(502, unavailable.code, unavailable.message);
    const item = { result: parseObservation(data.result), session: parseSession(data.session) };
    return Date.now() < deadlineMs && isLive(config, item, cutoff) ? item : timeout();
  } catch {
    return error(503, unavailable.code, unavailable.message);
  }
}

export async function refreshTrackedFeeds(env: WorkerEnv) {
  const config = readGatewayConfig(env.NANOFETCH_GATEWAY_CONFIG);
  if (!config.collectorUrl || !config.tracked.some(feed => feed.intervalSeconds)) return;
  const rows = await env.SERVICE_DB.prepare("SELECT policy_hash FROM paused_feeds").all<{ policy_hash: Hash }>();
  const paused = new Set(rows.results.map(row => row.policy_hash));
  const jobs = config.tracked.filter(feed => feed.intervalSeconds && !paused.has(feed.policyHash));
  if (!jobs.length) return;
  const archive = await createArchive(env.SERVICE_DB, env.EVIDENCE_BUCKET, config);
  const now = Date.now();
  async function run() {
    for (let job = jobs.shift(); job; job = jobs.shift()) {
      const { policyHash, intervalSeconds } = job;
      if (!intervalSeconds) continue;
      const cutoff = now - now % (intervalSeconds * 1000) - 1;
      try {
        if (((await archive.latest(policyHash))?.observedAtMs ?? 0) > cutoff) continue;
        const policy = await archive.policy(policyHash);
        if (!policy || admission(config, { policy, policyHash })) continue;
        const item = await collect(env, config, { policy, policyHash }, cutoff, Date.now() + config.deadlineSeconds * 1000);
        if (item instanceof Response) {
          console.warn("Scheduled collection failed", policyHash, item.status);
          continue;
        }
        await archive.save(policyHash, policy, item.result, item.session);
      } catch {
        console.warn("Scheduled feed unavailable", policyHash);
      }
    }
  }
  await Promise.all(Array.from({ length: 4 }, run));
}
