import { bytesToHex, hexToBytes } from "viem";
import type { DurableObjectState } from "@cloudflare/workers-types";
import {
  GNARK, canonicalJson, hashPolicy, parseObservation, parsePolicy, parseSession, PolicyError,
  type Hash, type ObservationResult, type Policy, type SessionRecord,
} from "@nanofetch/sdk";
import { error, InvalidRequest, PayloadTooLarge, readJson, record, timestamp } from "../routes/api/validation.ts";
import { archiveScope, createArchive, workKey } from "./archive.ts";
import { readGatewayConfigEnv, type GatewayConfig, type WorkerEnv } from "./config.ts";
import { LostAdmission, poolApi, sameBoot, type Work } from "./pool-api.ts";
import { Renewal } from "./renewal.ts";
import { verifierReady, verifyCollectedObservation } from "./verifier.ts";

export type Collected = { result: ObservationResult; session: SessionRecord };
type Failure = { status: number; code: string; message: string };
const unavailable = { status: 503, code: "COLLECTOR_UNAVAILABLE", message: "The observation collector is unavailable." };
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
  return !!(session.registrationProofs?.[GNARK] ?? session.registrationProof) && result.keyHash === session.keyHash && session.issuedAtMs <= now && now < session.expiresAtMs &&
    result.observedAtMs > cutoff && age >= -config.maxFutureSkewMs && age <= config.maxLiveAgeSeconds * 1000 &&
    (result.payload.length - 2) / 2 <= (config.limits.maxPayloadBytes ?? 65_536);
}

export function coordinator(env: WorkerEnv, config: GatewayConfig) {
  return env.POOL_COORDINATOR.getByName("pool:" + config.deployment);
}

type Outcome = Collected | Failure;

export class CollectionQueue {
  private readonly pending = new Map<string, Promise<Outcome>>();
  private readonly queue: (() => void)[] = [];
  private running = 0;

  enqueue(id: string, start: () => Promise<Outcome>): Promise<Outcome> {
    const existing = this.pending.get(id);
    if (existing) return existing;
    if (this.pending.size >= 32) return Promise.resolve(unavailable);
    const pending = new Promise<Outcome>(resolve => {
      const run = () => {
        ++this.running;
        void start().catch(() => unavailable).then(outcome => {
          this.pending.delete(id);
          --this.running;
          this.queue.shift()?.();
          resolve(outcome);
        });
      };
      if (this.running < 2) run();
      else this.queue.push(run);
    });
    this.pending.set(id, pending);
    return pending;
  }
}

export class PoolCoordinator {
  private previews: number[] = [];
  private readonly queue = new CollectionQueue();
  private waiters = 0;
  private renewal?: Renewal;

  constructor(private readonly state: Pick<DurableObjectState, "waitUntil" | "storage">, private readonly env: WorkerEnv) {}

  private config() {
    return readGatewayConfigEnv(this.env);
  }

  private scheduler(config: GatewayConfig) {
    if (!config.pool) throw new Error("Missing pool.");
    return this.renewal ??= new Renewal(this.state.storage, this.env, config, config.pool);
  }

  async alarm() {
    const config = this.config();
    if (config.pool) await this.scheduler(config).tick();
  }

  private async dispatch(config: GatewayConfig, work: Work, key: Uint8Array, deadline: number, retry = true): Promise<Outcome> {
    const { env } = this;
    const pool = config.pool;
    if (!pool || Date.now() >= deadline || !verifierReady(env, pool.manifestDigest)) return unavailable;
    const scheduler = this.scheduler(config);
    const duration = work.policy.time.maxRequestDurationMs + 5000;
    const active = await scheduler.select(deadline, duration);
    if (!active) {
      this.state.waitUntil(scheduler.tick());
      return unavailable;
    }
    const { key: selector, session } = active;
    const { replicaId, bootGeneration, sessionGeneration, keyHash } = selector;
    const scope = archiveScope(config);
    const id = bytesToHex(key).slice(2);
    const now = Date.now();
    const expiry = Math.min(deadline, now + duration);
    if (expiry <= now || expiry >= session.expiresAtMs) return unavailable;
    const db = env.SERVICE_DB;
    const generation = await db.prepare(`INSERT INTO jobs (scope, job_id, work_key, status, lease_until_ms,
        attempt_generation, replica, boot_generation, session_generation, key_hash)
      VALUES (?, ?, ?, 'running', ?, 1, ?, ?, ?, ?)
      ON CONFLICT(scope, job_id) DO UPDATE SET status = 'running', lease_until_ms = excluded.lease_until_ms,
        attempt_generation = attempt_generation + 1, replica = excluded.replica, boot_generation = excluded.boot_generation,
        session_generation = excluded.session_generation, key_hash = excluded.key_hash
      WHERE lease_until_ms IS NULL OR lease_until_ms <= ? RETURNING attempt_generation`)
      .bind(scope, id, key, expiry, replicaId, bootGeneration, sessionGeneration, hexToBytes(keyHash), now)
      .first<number>("attempt_generation");
    if (!generation) return unavailable;
    const api = poolApi(env, config, pool);
    let lost = false;
    let outcome: Outcome = unavailable;
    try {
      if (session.expiresAtMs <= Date.now() + duration) return unavailable;
      const result = await api.collect(selector, work, id, generation, expiry);
      const check = await verifyCollectedObservation({ env, ...work, result, session });
      if (!check.ok) outcome = { status: check.code === "VERIFIER_UNAVAILABLE" ? 503 : 502, code: check.code, message: check.message };
      else if (sameBoot(await api.inventory(expiry), selector) && isLive(config, { result, session }, 1)) outcome = { result, session };
    } catch (cause) {
      lost = cause instanceof LostAdmission;
    } finally {
      const update = await db.prepare(`UPDATE jobs SET status = ?, lease_until_ms = NULL
        WHERE scope = ? AND job_id = ? AND attempt_generation = ? AND status = 'running' AND lease_until_ms > ?
        AND replica = ? AND boot_generation = ? AND session_generation = ? AND key_hash = ?`)
        .bind("result" in outcome ? "complete" : "failed", scope, id, generation, Date.now(), replicaId, bootGeneration,
          sessionGeneration, hexToBytes(keyHash)).run();
      if (update.meta.changes !== 1 || Date.now() >= expiry) outcome = unavailable;
    }
    if (lost && retry && Date.now() < deadline) return this.dispatch(config, work, key, deadline, false);
    return outcome;
  }

  async fetch(request: Request) {
    const path = new URL(request.url).pathname;
    if (request.method === "POST" && path === "/preview") {
      const now = Date.now();
      this.previews = this.previews.filter(time => now - time < 60_000);
      if (this.previews.length >= 20) return new Response(null, { status: 429 });
      this.previews.push(now);
      return new Response(null, { status: 204 });
    }
    try {
      const config = this.config();
      if (!config.collectorUrl || !config.pool) return unconfigured();
      if (request.method === "GET" && path === "/health") {
        const active = await this.scheduler(config).select(Date.now() + 5000, 5000);
        return Response.json({ collector: active ? "ready" : "unavailable" });
      }
      if (request.method === "POST" && path === "/tick") {
        if (await this.state.storage.get("pool")) this.state.waitUntil(this.scheduler(config).tick());
        return new Response(null, { status: 204 });
      }
      if (request.method !== "POST" || path !== "/collect") return new Response(null, { status: 404 });
      if (this.waiters >= 128) return error(503, unavailable.code, unavailable.message);
      ++this.waiters;
      try {
        return await this.collect(request, config);
      } finally {
        --this.waiters;
      }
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
    if (!config.pool) return unconfigured();
    const key = await workKey(config.pool, policy);
    const id = bytesToHex(key).slice(2);
    while (Date.now() < deadline) {
      const pending = this.queue.enqueue(id, async () => {
        if (Date.now() >= deadline) return { ...unavailable, status: 504 };
        const outcome = await this.dispatch(config, work, key, deadline);
        return Date.now() >= deadline ? { ...unavailable, status: 504 } : outcome;
      });
      this.state.waitUntil(pending);
      // A buyer can time out without cancelling collection for the other waiters.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const remaining = Math.max(0, deadline - Date.now());
      const expired = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), remaining); });
      const outcome = await Promise.race([pending, expired]).finally(() => clearTimeout(timer));
      if (!outcome || Date.now() >= deadline) return timeout();
      // A previous waiter's lease may have ended while a later buyer still has time.
      if ("status" in outcome && outcome.status === 504) continue;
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
  if (!config.collectorUrl || !config.pool) return unconfigured();
  if (deadlineMs <= Date.now()) return timeout();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const reply = coordinator(env, config).fetch("https://pool/collect", {
      method: "POST", body: JSON.stringify({ ...work, cutoff, deadlineMs }),
    });
    const expired = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), deadlineMs - Date.now()); });
    const response = await Promise.race([reply, expired]);
    if (!response) return timeout();
    const data: unknown = await response.json();
    if (!response.ok) return Response.json(data, { status: response.status });
    if (!record(data)) return error(502, unavailable.code, unavailable.message);
    const item = { result: parseObservation(data.result), session: parseSession(data.session) };
    return Date.now() < deadlineMs && isLive(config, item, cutoff) ? item : timeout();
  } catch {
    return Date.now() >= deadlineMs ? timeout() : error(503, unavailable.code, unavailable.message);
  } finally {
    clearTimeout(timer);
  }
}

export async function refreshTrackedFeeds(env: WorkerEnv) {
  const config = readGatewayConfigEnv(env);
  const pool = config.pool;
  if (!config.collectorUrl || !pool) return;
  await coordinator(env, config).fetch("https://pool/tick", { method: "POST" });
  if (!config.tracked.some(feed => feed.intervalSeconds)) return;
  const rows = await env.SERVICE_DB.prepare("SELECT policy_hash FROM paused_feeds").all<{ policy_hash: Hash }>();
  const paused = new Set(rows.results.map(row => row.policy_hash));
  const approved = new Set(config.approvedSources);
  const jobs = config.tracked.filter(feed => feed.intervalSeconds && approved.has(feed.policyHash) && !paused.has(feed.policyHash));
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
        const key = await workKey(pool!, policy);
        const claim = await env.SERVICE_DB.prepare(`INSERT INTO schedules (scope, work_key, interval_start_ms)
          VALUES (?, ?, ?) ON CONFLICT(scope, work_key) DO UPDATE SET interval_start_ms = excluded.interval_start_ms
          WHERE interval_start_ms < excluded.interval_start_ms`).bind(archiveScope(config), key, cutoff + 1).run();
        if (!claim.meta.changes) continue;
        const item = await collect(env, config, { policy, policyHash }, cutoff, Date.now() + config.deadlineSeconds * 1000);
        if (item instanceof Response) {
          // Retry after a collector restart without clearing a claim for a newer interval.
          if (item.status === 503) {
            await env.SERVICE_DB.prepare("DELETE FROM schedules WHERE scope = ? AND work_key = ? AND interval_start_ms = ?")
              .bind(archiveScope(config), key, cutoff + 1).run();
          }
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
