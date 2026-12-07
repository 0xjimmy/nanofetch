import type { DurableObjectStorage } from "@cloudflare/workers-types";

import type { GatewayDependencies } from "../gateway/app.ts";
import {
  eligibleForProof, failObservation, finishObservation, markStep, ObservationError, proveObservation,
} from "../gateway/observation-work.ts";
import type { ObservationQueue, QueuedObservation } from "../gateway/observation-work.ts";
import type { JobRecord } from "../types.ts";
import type { FleetControl } from "./control.ts";

const RETRY_MS = 2_000;
const IDLE_RETRY_MS = 30_000;
const REQUEST_TTL_MS = 15 * 60_000;
const MAX_QUEUE_WAIT_MS = 10 * 60_000;
const MAX_PENDING = 100;

type State = Awaited<ReturnType<ObservationQueue["status"]>>;
type Row = { payload: string; admitted_ms: number };

export class FleetQueue implements ObservationQueue {
  private readonly storage: DurableObjectStorage;
  private readonly idleMs: number;
  private readonly sql;
  private advancing = false;

  constructor(storage: DurableObjectStorage, idleMs = 300_000) {
    this.storage = storage;
    this.idleMs = idleMs;
    this.sql = storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        job_id TEXT PRIMARY KEY, request_key TEXT UNIQUE NOT NULL, proof_key TEXT NOT NULL,
        payload TEXT NOT NULL, admitted_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tasks_proof ON tasks(proof_key);
      CREATE TABLE IF NOT EXISTS recent (request_key TEXT PRIMARY KEY, job_id TEXT NOT NULL, expires_ms INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS lifecycle (
        id INTEGER PRIMARY KEY CHECK (id = 1), phase TEXT NOT NULL DEFAULT 'unknown', idle_at_ms INTEGER
      );
      INSERT OR IGNORE INTO lifecycle(id) VALUES (1);
    `);
  }

  private state() {
    return this.sql.exec<{ phase: State; idle_at_ms: number | null }>(
      "SELECT phase, idle_at_ms FROM lifecycle WHERE id = 1",
    ).one();
  }

  async status(): Promise<State> {
    if (this.idleMs === 0 && !this.first()) return "unknown";
    return this.state().phase;
  }

  async pending(jobId: string): Promise<JobRecord | null> {
    const entry = this.sql.exec<Row>("SELECT payload, admitted_ms FROM tasks WHERE job_id = ?", jobId).toArray()[0];
    return entry ? (JSON.parse(entry.payload) as QueuedObservation).job : null;
  }

  async lookup(requestKey: string, includeRecent: boolean): Promise<string | null> {
    const active = this.sql.exec<{ job_id: string }>("SELECT job_id FROM tasks WHERE request_key = ?", requestKey)
      .toArray()[0];
    if (active || !includeRecent) return active?.job_id ?? null;
    return this.sql.exec<{ job_id: string }>("SELECT job_id FROM recent WHERE request_key = ? AND expires_ms > ?",
      requestKey, Date.now()).toArray()[0]?.job_id ?? null;
  }

  private setPhase(phase: State) {
    this.sql.exec("UPDATE lifecycle SET phase = ? WHERE id = 1", phase);
  }

  private async wake(atMs: number) {
    const scheduled = await this.storage.getAlarm();
    if (scheduled === null || scheduled > atMs) await this.storage.setAlarm(atMs);
  }

  async submit(work: QueuedObservation): Promise<{ jobId: string } | { full: true }> {
    const now = Date.now();
    const result = this.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM recent WHERE expires_ms <= ?", now);
      const active = this.sql.exec<{ job_id: string }>(
        "SELECT job_id FROM tasks WHERE request_key = ? UNION ALL SELECT job_id FROM recent WHERE request_key = ? LIMIT 1",
        work.requestKey, work.requestKey,
      ).toArray()[0];
      if (active) return { jobId: active.job_id };
      if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tasks").one().n >= MAX_PENDING) return { full: true } as const;
      const conflict = this.sql.exec("SELECT 1 FROM tasks WHERE job_id = ?", work.job.jobId).toArray().length;
      if (conflict) work.job.jobId = "job_" + crypto.randomUUID();
      markStep(work.job, "fleet_ready", "running", "Queued for the Nitro prover.");
      this.sql.exec("INSERT INTO tasks VALUES (?, ?, ?, ?, ?)",
        work.job.jobId, work.requestKey, work.proofKey, JSON.stringify(work), now);
      this.sql.exec("UPDATE lifecycle SET idle_at_ms = NULL WHERE id = 1");
      return { jobId: work.job.jobId };
    });
    if (!("full" in result)) await this.wake(now + 1);
    return result;
  }

  private first() {
    return this.sql.exec<Row>("SELECT payload, admitted_ms FROM tasks ORDER BY rowid LIMIT 1").toArray()[0];
  }

  private group(key: string): QueuedObservation[] {
    return this.sql.exec<Row>("SELECT payload, admitted_ms FROM tasks WHERE proof_key = ? ORDER BY rowid", key)
      .toArray().map(({ payload }) => JSON.parse(payload) as QueuedObservation);
  }

  private complete(work: QueuedObservation, terminal: JobRecord) {
    this.storage.transactionSync(() => {
      if (terminal.status === "completed" || terminal.error?.charged !== false) {
        this.sql.exec("INSERT OR REPLACE INTO recent VALUES (?, ?, ?)",
          work.requestKey, work.job.jobId, Date.now() + REQUEST_TTL_MS);
      }
      this.sql.exec("DELETE FROM tasks WHERE job_id = ?", work.job.jobId);
      if (!this.first()) {
        const deadline = this.idleMs === 0 ? null : Date.now() + this.idleMs;
        this.sql.exec("UPDATE lifecycle SET idle_at_ms = ? WHERE id = 1", deadline);
      }
    });
  }

  private async save(deps: GatewayDependencies, job: JobRecord) {
    job.updatedAtMs = Date.now();
    const current = await deps.store.getJob(job.jobId);
    if (current) await deps.store.updateJob(job);
    else await deps.store.createJob(job);
  }

  private async reject(deps: GatewayDependencies, work: QueuedObservation, proofError: ObservationError) {
    await failObservation(work.job, (job) => this.save(deps, job), proofError.failure, proofError.status);
    this.complete(work, work.job);
  }

  private async ready(deps: GatewayDependencies, control: FleetControl): Promise<"ready" | "wait" | "lost"> {
    const ec2 = await control.status();
    if (ec2 === "terminated" || ec2 === "shutting-down") return "lost";
    if (ec2 === "stopping") {
      this.setPhase("stopping");
      return "wait";
    }
    if (ec2 === "stopped") {
      this.setPhase("starting");
      await control.start();
      return "wait";
    }
    if (ec2 === "running" && this.idleMs > 0 && this.state().phase === "stopping") {
      // A stop may have reached EC2 even if the prior control call lost its reply.
      await control.stop();
      return "wait";
    }
    if (ec2 === "pending") {
      this.setPhase("starting");
      return "wait";
    }
    const health = await deps.prover.health();
    if (!health.ok) {
      this.setPhase("starting");
      return "wait";
    }
    this.setPhase("ready");
    return (health.activeJobs ?? 0) === 0 && health.raw?.["proofBusy"] !== true ? "ready" : "wait";
  }

  private async idle(deps: GatewayDependencies, control: FleetControl) {
    const state = this.state();
    if (state.idle_at_ms === null) return;
    if (this.idleMs === 0) {
      this.sql.exec("UPDATE lifecycle SET idle_at_ms = NULL WHERE id = 1");
      return;
    }
    if (state.idle_at_ms > Date.now()) {
      await this.wake(state.idle_at_ms);
      return;
    }
    const actual = await control.status();
    if (actual === "stopped" || actual === "terminated" || actual === "shutting-down") {
      this.setPhase("stopped");
      this.sql.exec("UPDATE lifecycle SET idle_at_ms = NULL WHERE id = 1");
      return;
    }
    if (actual !== "running") {
      await this.wake(Date.now() + IDLE_RETRY_MS);
      return;
    }
    if (state.phase !== "stopping") {
      const health = await deps.prover.health();
      if (!health.ok || health.activeJobs !== 0 || health.raw?.["proofBusy"] !== false) {
        await this.wake(Date.now() + IDLE_RETRY_MS);
        return;
      }
    }
    const shouldStop = this.storage.transactionSync(() => {
      if (this.first() || this.state().idle_at_ms !== state.idle_at_ms) return false;
      this.setPhase("stopping");
      return true;
    });
    if (!shouldStop) return;
    await control.stop();
    await this.wake(Date.now() + IDLE_RETRY_MS);
  }

  private async restore(deps: GatewayDependencies, work: QueuedObservation): Promise<boolean> {
    const current = await deps.store.getJob(work.job.jobId);
    if (current && current.status !== "running") {
      this.complete(work, current);
      return true;
    }
    const saved = await deps.store.getObservation(work.observationId);
    if (!saved?.receipt) return false;
    work.job.status = "completed";
    work.job.observationId = saved.observationId;
    // Prefer the pipeline phases saved immediately before charging.
    if (current) work.job.steps = current.steps;
    markStep(work.job, "archived_r2", "ok");
    markStep(work.job, "payment_settled", "ok");
    await this.save(deps, work.job);
    this.complete(work, work.job);
    return true;
  }

  async advance(deps: GatewayDependencies, control: FleetControl) {
    if (this.advancing) {
      await this.wake(Date.now() + 60_000);
      return;
    }
    this.advancing = true;
    try {
      const row = this.first();
      if (!row) {
        try {
          await this.idle(deps, control);
        } catch {
          await this.wake(Date.now() + IDLE_RETRY_MS);
        }
        return;
      }

      // Keep a durable wake-up scheduled in case this isolate is evicted mid-proof.
      await this.wake(Date.now() + 120_000);
      const first = JSON.parse(row.payload) as QueuedObservation;
      if (await this.restore(deps, first)) return;
      if (Date.now() - row.admitted_ms >= MAX_QUEUE_WAIT_MS) {
        await this.reject(deps, first, new ObservationError({
          stage: "prover", code: "queue_timeout", message: "The job could not get a ready Nitro host in time.",
        }, 504));
        return;
      }
      if (!await eligibleForProof(deps, first)) {
        await this.reject(deps, first, new ObservationError({
          stage: "auth", code: "authorization_expired", message: "The quota or payment authorization is no longer available.",
        }, first.buyer.mode === "api-key" ? 429 : 402));
        return;
      }
      const readiness = await this.ready(deps, control).catch(() => "wait" as const);
      const save = (job: JobRecord) => this.save(deps, job);
      if (readiness === "lost") {
        await this.reject(deps, first, new ObservationError({
          stage: "prover", code: "host_unavailable", message: "The Nitro host is no longer available.",
        }, 503));
        return;
      }
      if (readiness === "wait") {
        markStep(first.job, "fleet_ready", "running", `Nitro is ${this.state().phase}. The job is waiting for a ready prover.`);
        await save(first.job);
        return;
      }
      markStep(first.job, "fleet_ready", "ok", "The Nitro host is ready.");
      try {
        const verified = await proveObservation(deps, first, save);
        // Include callers that joined the proof while EC2 was working.
        for (const member of this.group(first.proofKey)) {
          if (await this.restore(deps, member)) continue;
          if (member.job.jobId !== first.job.jobId) {
            const shared = first.job.steps.filter(({ name }) => [
              "prover_dispatched", "nitro_fetched", "proof_generated", "enclave_observed",
            ].includes(name));
            member.job.steps = member.job.steps.map((step) => shared.find(({ name }) => name === step.name) ?? step);
            const wait = member.job.steps.find(({ name }) => name === "fleet_ready");
            const hostReadyAt = first.job.steps.find(({ name }) => name === "fleet_ready")?.finishedAtMs;
            if (wait && hostReadyAt !== undefined) {
              wait.startedAtMs ??= member.job.createdAtMs;
              wait.finishedAtMs = Math.max(wait.startedAtMs, hostReadyAt);
              wait.durationMs = wait.finishedAtMs - wait.startedAtMs;
            }
            markStep(member.job, "fleet_ready", "ok", "Reused the in-flight proof for the same signed request.");
          } else {
            member.job = first.job;
          }
          await finishObservation(deps, member, verified, save, true);
          this.complete(member, member.job);
        }
      } catch (error) {
        if (!(error instanceof ObservationError)) throw error;
        for (const member of this.group(first.proofKey)) {
          if (await this.restore(deps, member)) continue;
          if (member.job.jobId === first.job.jobId) member.job = first.job;
          await this.reject(deps, member, error);
        }
      }
    } finally {
      this.advancing = false;
      const next = this.first() ? Date.now() + RETRY_MS : this.state().idle_at_ms;
      if (next !== null) await this.wake(next);
    }
  }
}
