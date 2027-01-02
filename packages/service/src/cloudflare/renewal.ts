import { bytesToHex } from "viem";
import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { GNARK, HYBRID, type Hash, type SessionRecord } from "@nanofetch/sdk";
import { archiveScope, createArchive } from "./archive.ts";
import type { GatewayConfig, PoolConfig, WorkerEnv } from "./config.ts";
import { poolApi, sameBoot, type Attempt, type Generation, type Inventory, type Selector } from "./pool-api.ts";
import { reconcilePublications } from "./publication.ts";
import { verifierReady, verifyRegistration } from "./verifier.ts";

type Evidence = { session: SessionRecord; evidenceDigest: Hash };
type Lease = {
  generation: Generation;
  deadline: number;
  attemptDeadline: number;
  attempt: Attempt;
  phase: "start" | "poll" | "release" | "publish";
  next: "fallback" | "publish" | "abandon";
  evidence?: Evidence;
  cancelled?: Attempt;
  proofs: number;
};
type State = {
  scope: string;
  inventory: Inventory;
  generation: number;
  nextStart: number;
  nextPublication: number;
  active?: Selector;
  retire?: Selector;
  lease?: Lease;
  releasing?: Attempt;
};

type Storage = Pick<DurableObjectStorage, "get" | "put" | "setAlarm">;
type Archive = Awaited<ReturnType<typeof createArchive>>;
type Api = ReturnType<typeof poolApi>;

function attempt(pool: PoolConfig, market = pool.market): Attempt {
  return { market, manifestDigest: pool.manifestDigest, jobId: bytesToHex(crypto.getRandomValues(new Uint8Array(32))).slice(2) };
}

export function newLease(pool: PoolConfig, generation: Generation, now: number): Lease {
  const budget = pool.renewBeforeSeconds * 1000;
  return {
    generation, deadline: now + budget, attempt: attempt(pool), proofs: 0, phase: "start", next: "abandon",
    attemptDeadline: now + (pool.market === "spot" && pool.onDemandFallback ? Math.floor(budget * 2 / 3) : budget),
  };
}

// A released Spot attempt can transition to one paid fallback. The new lease retains the evidence digest.
export function fallback(pool: PoolConfig, lease: Lease, now: number): Lease | undefined {
  if (lease.phase !== "release" || lease.next !== "fallback" || lease.attempt.market !== "spot" ||
      lease.cancelled || !pool.onDemandFallback || now >= lease.deadline) return;
  return {
    ...lease, cancelled: lease.attempt, attempt: attempt(pool, "on-demand"), attemptDeadline: lease.deadline,
    phase: "start", proofs: 0, next: "abandon",
  };
}

function owns(host: Inventory, selector: Selector, record: SessionRecord, active: boolean) {
  return sameBoot(host, selector) && host.keys.some(key => key.sessionGeneration === selector.sessionGeneration &&
    key.keyHash === selector.keyHash && key.keyHash === record.keyHash &&
    key.issuedAtMs === record.issuedAtMs && key.expiresAtMs === record.expiresAtMs &&
    (key.state === "active" || (!active && key.state === "pending")));
}

function matches(expected: SessionRecord, session: SessionRecord) {
  return expected.keyHash === session.keyHash && expected.publicKey === session.publicKey &&
    HYBRID.every(id => expected.publicKeys?.[id] === session.publicKeys?.[id]) &&
    expected.issuedAtMs === session.issuedAtMs && expected.expiresAtMs === session.expiresAtMs &&
    expected.deploymentId === session.deploymentId;
}

export class Renewal {
  private readonly api: Api;
  private readonly scope: string;
  private running: Promise<void> | undefined;

  constructor(private readonly storage: Storage, private readonly env: WorkerEnv,
    private readonly config: GatewayConfig, private readonly pool: PoolConfig) {
    this.api = poolApi(env, config, pool);
    this.scope = archiveScope(config);
  }

  // Only this task mutates inventory and leases. Dispatch can still read the active slot during proof generation.
  tick() {
    this.running ??= this.reconcile().finally(() => { this.running = undefined; });
    return this.running;
  }

  private async trusted(archive: Archive, inventory: Inventory, key: Selector, active: boolean) {
    const session = await archive.session(key.keyHash);
    if (session && owns(inventory, key, session, active) && session.deploymentId === this.pool.deploymentId &&
        session.expiresAtMs - session.issuedAtMs === this.pool.ttlSeconds * 1000 &&
        verifierReady(this.env, this.pool.manifestDigest) && await verifyRegistration(this.env, session)) return session;
  }

  async select(deadline: number, duration: number) {
    const state = await this.storage.get<State>("pool");
    if (!state?.active || state.scope !== this.scope) return;
    const key = state.active;
    const archive = await createArchive(this.env.SERVICE_DB, this.env.EVIDENCE_BUCKET, this.config);
    const session = await this.trusted(archive, await this.api.inventory(deadline), key, true);
    if (session && Date.now() + duration < session.expiresAtMs) return { key, session };
  }

  private async save(state: State, next = Date.now() + 5000) {
    await this.storage.setAlarm(Math.max(Date.now() + 100, next));
    await this.storage.put("pool", state);
  }

  private async reconcile() {
    const { api, pool, env, config } = this;
    const prior = await this.storage.get<State>("pool");
    // Arm recovery before any remote operation, including a failed collector health check.
    await this.storage.setAlarm(Date.now() + 15000);
    const previous = prior?.lease;
    // Cleanup must not depend on a healthy archive, collector or registry.
    if (prior?.releasing && previous?.phase !== "publish") {
      const status = await api.fleet("release", prior.releasing).catch(() => undefined);
      if (status?.state === "released") {
        delete prior.releasing;
        await this.storage.put("pool", prior);
      }
    }
    if (prior && previous && previous.phase !== "publish" &&
        (previous.phase === "release" || previous.attemptDeadline <= Date.now())) {
      if (previous.phase !== "release") this.failed(previous);
      if (prior.scope !== this.scope) previous.next = "abandon";
      return this.release(prior, previous);
    }
    const ready = verifierReady(env, pool.manifestDigest);
    const host = ready ? await api.inventory().catch(() => undefined) : undefined;
    if (!host || prior?.scope !== this.scope || !sameBoot(host, prior.inventory)) {
      if (prior && previous && previous.phase !== "publish") {
        previous.phase = "release";
        previous.next = "abandon";
        return this.release(prior, previous);
      }
      if (!host) {
        console.warn(ready ? "Collector unavailable" : "Verifier trust unavailable");
        await this.storage.setAlarm(Date.now() + 60000);
        return;
      }
    }
    const state: State = prior && prior.scope === this.scope && sameBoot(host, prior.inventory) ? prior : {
      scope: this.scope, inventory: host, generation: Math.max(0, ...host.keys.map(k => k.sessionGeneration)),
      nextStart: 0, nextPublication: 0, ...(prior?.releasing && { releasing: prior.releasing }),
    };
    state.inventory = host;
    await env.SERVICE_DB.prepare(`UPDATE jobs SET status = 'failed', lease_until_ms = NULL
      WHERE scope = ? AND status = 'running' AND (lease_until_ms <= ? OR replica <> ? OR boot_generation <> ?)`)
      .bind(this.scope, Date.now(), host.replicaId, host.bootGeneration).run();
    const archive = await createArchive(env.SERVICE_DB, env.EVIDENCE_BUCKET, config);
    if (state.retire) {
      await api.command("retire", state.retire);
      delete state.retire;
      await this.save(state);
      return;
    }
    const active = state.active && await this.trusted(archive, host, state.active, true);
    if (!active && state.lease?.phase !== "publish") delete state.active;
    if (active && state.nextPublication <= Date.now()) {
      await reconcilePublications(env, config, active).catch(() => false);
      state.nextPublication = Date.now() + 60000;
    }
    const budget = pool.renewBeforeSeconds * 1000;
    if (!state.lease) {
      // Recover a switch whose acknowledgement was lost, or remove orphaned slots after a release change.
      for (const slot of host.keys) {
        if (slot.state === "retiring" || slot.keyHash === active?.keyHash) continue;
        const selector = { replicaId: host.replicaId, bootGeneration: host.bootGeneration,
          sessionGeneration: slot.sessionGeneration, keyHash: slot.keyHash };
        if (slot.state === "active" && await this.trusted(archive, host, selector, true)) state.active = selector;
        else state.retire = selector;
        await this.save(state);
        return;
      }
      // A collector reboot must not start another prover while EC2 is still terminating this one.
      if (state.releasing) return this.save(state, Date.now() + 15000);
      const due = Math.max(state.nextStart, active ? active.expiresAtMs - budget : 0);
      if (due > Date.now() || host.keys.length >= 2) {
        await this.save(state, host.keys.length >= 2 ? Date.now() + 5000 : Math.min(due, state.nextPublication || due));
        return;
      }
      const now = Date.now();
      const generation = { replicaId: host.replicaId, bootGeneration: host.bootGeneration, sessionGeneration: ++state.generation };
      state.lease = newLease(pool, generation, now);
      await this.save(state);
    }
    const lease = state.lease;
    if (lease.phase === "publish") return this.publish(state, lease, archive, active);
    if (lease.phase !== "release") {
      try {
        if (lease.attemptDeadline <= Date.now()) this.failed(lease);
        else await this.advance(state, lease, archive);
      } catch {
        // A malformed proof or mismatched boot does not establish capacity loss.
        lease.phase = "release";
        lease.next = "abandon";
      }
    }
    if (lease.phase === "release") return this.release(state, lease);
    await this.save(state, Math.min(Date.now() + 5000, lease.attemptDeadline));
  }

  private async release(state: State, lease: Lease) {
    await this.save(state);
    const { state: status } = await this.api.fleet("release", lease.attempt);
    if (lease.next === "publish") {
      // The fleet acknowledges termination before EC2 removes the instance. Track cleanup across restarts.
      if (status === "pending") state.releasing = lease.attempt;
      else if (status !== "released") return;
      lease.phase = "publish";
    } else {
      if (status !== "released") return;
      const replacement = fallback(this.pool, lease, Date.now());
      if (replacement) {
        console.warn("Spot capacity lost. Starting the On-Demand attempt.", lease.attempt.jobId);
        state.lease = replacement;
      } else this.abandon(state, lease);
    }
    await this.save(state, Date.now() + 100);
  }

  private failed(lease: Lease) {
    lease.phase = "release";
    lease.next = lease.attempt.market === "spot" && this.pool.onDemandFallback ? "fallback" : "abandon";
  }

  private abandon(state: State, lease: Lease) {
    const slot = state.inventory.keys.find(k => k.sessionGeneration === lease.generation.sessionGeneration);
    const keyHash = lease.evidence?.session.keyHash ?? slot?.keyHash;
    if (keyHash) state.retire = { ...lease.generation, keyHash };
    delete state.lease;
    state.nextStart = Date.now() + 60000;
    console.warn("Session renewal failed", lease.attempt.jobId);
  }

  private async advance(state: State, lease: Lease, archive: Archive) {
    const { api } = this;
    const { generation, attemptDeadline, attempt: job } = lease;
    if (lease.evidence) {
      const saved = await archive.session(lease.evidence.session.keyHash);
      if (saved && matches(lease.evidence.session, saved) && await verifyRegistration(this.env, saved)) {
        lease.phase = "release";
        lease.next = "publish";
        return;
      }
    }
    // Check the old client token again in case EC2 listed a late Spot launch.
    if (lease.cancelled && (await api.fleet("release", lease.cancelled)).state !== "released") return;
    const status = await api.fleet(lease.phase === "start" ? "start" : "status", job, attemptDeadline)
      .catch(() => undefined);
    if (!status) return this.failed(lease);
    lease.phase = "poll";
    await this.save(state);
    if (status.state === "pending") return;
    if (status.state !== "running") return this.failed(lease);
    if (!await api.ready(status.ticket, attemptDeadline).catch(() => false)) return;
    const evidence = await api.boot(generation, attemptDeadline);
    if (lease.evidence && (!matches(lease.evidence.session, evidence.session) ||
        lease.evidence.evidenceDigest !== evidence.evidenceDigest)) throw new Error("Boot evidence changed.");
    // Never persist the document or the ticket. The parent retains the document until activation.
    lease.evidence = { session: evidence.session, evidenceDigest: evidence.evidenceDigest };
    const selector = { ...generation, keyHash: evidence.session.keyHash };
    if (!owns(await api.inventory(attemptDeadline), selector, evidence.session, false)) throw new Error("Slot lost.");
    if (++lease.proofs > 2) return this.failed(lease);
    await this.save(state, Math.min(attemptDeadline, Date.now() + 30000));
    const session = await api.prove(job.jobId, generation.sessionGeneration, status.ticket, evidence, attemptDeadline)
      .catch(() => undefined);
    if (!session) {
      if (lease.proofs < 2) return;
      return this.failed(lease);
    }
    if (!matches(evidence.session, session) || (session.registrationProofs?.[GNARK] ?? session.registrationProof)?.length !== 1154 ||
        !await verifyRegistration(this.env, session) || !owns(await api.inventory(attemptDeadline), selector, session, false)) {
      throw new Error("Unverified session.");
    }
    const current = await this.storage.get<State>("pool");
    if (current?.scope !== state.scope || current.lease?.attempt.jobId !== job.jobId ||
        current.lease.phase !== "poll" || !sameBoot(generation, current.inventory) ||
        current.lease.generation.sessionGeneration !== generation.sessionGeneration || Date.now() >= attemptDeadline) {
      throw new Error("Stale attempt.");
    }
    await archive.saveSession(session);
    lease.phase = "release";
    lease.next = "publish";
  }

  private async publish(state: State, lease: Lease, archive: Archive, active: SessionRecord | undefined) {
    if (!lease.evidence) throw new Error("Missing boot commitment.");
    const keyHash = lease.evidence.session.keyHash;
    const key = { ...lease.generation, keyHash };
    const session = await this.trusted(archive, state.inventory, key, false);
    if (!session || !matches(lease.evidence.session, session)) {
      this.abandon(state, lease);
      return this.save(state);
    }
    const confirmed = await reconcilePublications(this.env, this.config, session).catch(() => false);
    const lastSafe = (active?.expiresAtMs ?? 0) - (this.config.limits.maxRequestDurationMs ?? 30000) - 5000;
    if (!confirmed && Date.now() < lastSafe) return this.save(state, Math.min(Date.now() + 15000, lastSafe));
    const host = await this.api.inventory();
    const current = await this.storage.get<State>("pool");
    if (current?.scope !== this.scope || current.lease?.phase !== "publish" ||
        current.lease.attempt.jobId !== lease.attempt.jobId || !owns(host, key, session, false) ||
        !verifierReady(this.env, this.pool.manifestDigest) || !await verifyRegistration(this.env, session)) return;
    await this.api.command("activate", key);
    if (state.active) state.retire = state.active;
    state.active = key;
    state.nextPublication = Date.now() + 60000;
    delete state.lease;
    await this.save(state, Date.now() + 100);
  }
}
