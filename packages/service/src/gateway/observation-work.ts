import { BbCacheMiss, BbProofRejected, BbVerifierUnavailable, ZK_EVIDENCE, ZK_MAX_AGE_MS } from "../prover/zk.ts";

export const PURCHASE_RESERVATION_TTL_MS = 30_000;
import type { BbEvidence } from "../prover/zk.ts";
import type { PaymentQuote } from "../payments/index.ts";
import { checkLiveFreshness } from "../protocol/index.ts";
import type { DecodedObservation, FeedPolicy, JobRecord, JobStepName, JobStepStatus, ObservationDetail, ObserveFailure, ProverObserveRequest, PurchaseRecord } from "../types.ts";
import { getDepsRuntime, JOB_HEADER } from "./app.ts";
import type { GatewayDependencies } from "./app.ts";
import { decodeEvidence, makeResponse, verifyObservationEvidence } from "./routes/observe.ts";

export const observationSteps: ReadonlyArray<readonly [JobStepName, string]> = [
  ["auth_checked", "Authorize request"],
  ["fleet_ready", "Wait for Nitro"],
  ["cache_checked", "Look up cached proofs"],
  ["prover_dispatched", "Wait for EC2 proof"],
  ["nitro_fetched", "Fetch and attest"],
  ["proof_generated", "Generate ZK proof"],
  ["enclave_observed", "Verify ZK evidence"],
  ["archived_r2", "Archive verified observation"],
  ["payment_settled", "Settle payment or use quota"],
];

export interface SelectedObservation {
  request: ProverObserveRequest;
  feedName: string | null;
  policy: FeedPolicy;
  policyHash: string;
  requestHash: string;
  evidenceKind: typeof ZK_EVIDENCE;
  source?: "bundled" | "custom" | "inline";
}

type PaymentBuyer = PaymentQuote & {
  mode: "mpp" | "x402";
  purchaseId: string;
  payer: string;
  url: string;
  credential: string;
  validBefore?: string;
};

export type ObservationBuyer = { mode: "api-key"; keyHash: string; quotaLimit: number } | PaymentBuyer;

export interface ObservationWork {
  job: JobRecord;
  selected: SelectedObservation;
  observationId: string;
  buyer: ObservationBuyer;
}

export interface QueuedObservation extends ObservationWork {
  requestKey: string;
  proofKey: string;
}

export interface ObservationQueue {
  lookup(requestKey: string, includeRecent: boolean): Promise<string | null>;
  submit(work: QueuedObservation): Promise<{ jobId: string } | { full: true }>;
  status(): Promise<"unknown" | "stopped" | "starting" | "ready" | "stopping">;
  pending(jobId: string): Promise<JobRecord | null>;
}

export function markStep(job: JobRecord, name: JobStepName, status: JobStepStatus, detail?: string) {
  const step = job.steps.find((item) => item.name === name);
  if (!step) return;
  const now = Date.now();
  step.status = status;
  step.startedAtMs ??= now;
  if (status !== "running") {
    step.finishedAtMs ??= now;
    step.durationMs = step.finishedAtMs - step.startedAtMs;
  }
  if (detail !== undefined) step.detail = detail;
}

function timing(job: JobRecord, name: JobStepName, durationMs: number) {
  markStep(job, name, "ok");
  const step = job.steps.find((item) => item.name === name);
  if (step) step.durationMs = durationMs;
}

export class ObservationError extends Error {
  readonly failure: ObserveFailure;
  readonly status: number;

  constructor(failure: ObserveFailure, status: number) {
    super(failure.message);
    this.failure = failure;
    this.status = status;
  }
}

export interface VerifiedObservation {
  envelope: BbEvidence;
  decoded: DecodedObservation;
  observedAtMs: number;
  proverMs: number;
}

type Progress = (job: JobRecord) => Promise<void>;

export async function proveObservation(
  deps: GatewayDependencies,
  { selected, job }: ObservationWork,
  save: Progress,
  signal?: AbortSignal,
): Promise<VerifiedObservation> {
  const now = deps.nowMs ?? Date.now;
  markStep(job, "cache_checked", "running");
  await save(job);
  const hints = await deps.proofs.hints(deps.store, now()).catch(() => []);
  markStep(job, "cache_checked", "ok");
  markStep(job, "prover_dispatched", "running");
  markStep(job, "nitro_fetched", "running");
  await save(job);

  let proverMs = 0;
  let enclaveMs = 0;
  let proofMs = 0;
  let verificationMs = 0;
  let allTimings = true;
  for (let sentHints = hints; ; sentHints = []) {
    const request = sentHints.length ? { ...selected.request, knownChainStates: sentHints } : selected.request;
    const result = await deps.prover.observe(request, {
      ...(signal ? { signal } : {}),
      onStage: async (stage) => {
        if (stage.name === "fetched") {
          timing(job, "nitro_fetched", enclaveMs + stage.enclaveMs);
          markStep(job, "proof_generated", "running");
          await save(job);
        }
      },
    });
    proverMs += result.durationMs;
    if (!result.ok) {
      markStep(job, "prover_dispatched", "failed");
      const proofStep = job.steps.find((item) => item.name === "proof_generated");
      const fetchStep = job.steps.find((item) => item.name === "nitro_fetched");
      if (proofStep?.status === "running") markStep(job, "proof_generated", "failed");
      else if (fetchStep?.status === "running") markStep(job, "nitro_fetched", "failed");
      const { httpStatus, failure } = result;
      if ([400, 429, 501, 502, 503, 504].includes(httpStatus)) throw new ObservationError(failure, httpStatus);
      throw new ObservationError({ ...failure, upstreamStatus: failure.upstreamStatus ?? httpStatus }, 502);
    }
    allTimings &&= result.stages !== undefined;
    enclaveMs += result.stages?.enclaveMs ?? 0;
    proofMs += result.stages?.proofMs ?? 0;
    markStep(job, "prover_dispatched", "ok");
    timing(job, "prover_dispatched", proverMs);
    if (allTimings) {
      timing(job, "nitro_fetched", enclaveMs);
      timing(job, "proof_generated", proofMs);
    } else {
      markStep(job, "nitro_fetched", "skipped");
      markStep(job, "proof_generated", "skipped");
    }
    markStep(job, "enclave_observed", "running");
    await save(job);

    let reused = 0;
    const verificationStarted = performance.now();
    try {
      const { evidence, reused: reusedLinks } = await deps.proofs.complete(result.envelope, deps.store, now());
      reused = reusedLinks;
      if (reused && !sentHints.length) throw new Error("The prover omitted an unrequested prefix.");
      const decoded = await decodeEvidence(evidence, selected.policy);
      const { header } = decoded;
      if (evidence.protocolVersion !== header.version || header.feedId !== selected.policy.feedId
        || header.policyHash !== selected.policyHash || header.requestHash !== selected.requestHash
        || header.challenge !== selected.request.challenge
        || (selected.request.expectedCaHash !== undefined && header.caBundleHash !== selected.request.expectedCaHash)) {
        throw new Error("The payload commitments do not match the request.");
      }
      const observedAtMs = await verifyObservationEvidence(evidence, selected.policy, decoded, deps, false, signal);
      markStep(job, "cache_checked", "ok", `Reused ${reused} of ${evidence.chainLinks.length} certificate proofs.`);
      verificationMs += Math.round(performance.now() - verificationStarted);
      timing(job, "enclave_observed", verificationMs);
      await save(job);
      await deps.proofs.cacheVerified(evidence, deps.store, now()).catch(() => {});
      return { envelope: evidence, decoded, observedAtMs, proverMs };
    } catch (error) {
      if (sentHints.length && (error instanceof BbCacheMiss || (reused > 0 && error instanceof BbProofRejected))) {
        verificationMs += Math.round(performance.now() - verificationStarted);
        markStep(job, "cache_checked", "ok", "The cached prefix did not verify. Requesting a complete chain.");
        markStep(job, "prover_dispatched", "running");
        markStep(job, "nitro_fetched", "running");
        const proofStep = job.steps.find((item) => item.name === "proof_generated");
        if (proofStep) {
          proofStep.status = "pending";
          delete proofStep.finishedAtMs;
          delete proofStep.durationMs;
        }
        await save(job);
        continue;
      }
      markStep(job, "enclave_observed", "failed");
      if (error instanceof BbVerifierUnavailable) {
        throw new ObservationError({
          stage: "proof", code: "verifier_unavailable", message: error.message,
        }, 503);
      }
      throw new ObservationError({
        stage: "proof", code: "invalid_evidence", message: error instanceof Error ? error.message : "The evidence is invalid.",
      }, 502);
    }
  }
}

function json(job: JobRecord, result: unknown, status = 200, headers = new Headers()): Response {
  headers.set(JOB_HEADER, job.jobId);
  headers.set("Cache-Control", "no-store");
  return Response.json(result, { status, headers });
}

export async function failObservation(
  job: JobRecord, save: Progress, failure: ObserveFailure, status: number, charged: boolean | null = false,
  response?: Response,
): Promise<Response> {
  job.status = "failed";
  job.error = { ...failure, charged };
  for (const step of job.steps) {
    if (step.status === "running") markStep(job, step.name, "failed");
    if (step.status === "pending") step.status = "skipped";
  }
  await save(job);
  if (!response) return json(job, job.error, status);
  const headers = new Headers(response.headers);
  headers.set(JOB_HEADER, job.jobId);
  headers.set("Cache-Control", "no-store");
  return new Response(response.body, { status: response.status, headers });
}

export async function eligibleForProof(deps: GatewayDependencies, work: ObservationWork): Promise<boolean> {
  const { buyer } = work;
  if (buyer.mode !== "api-key") {
    return buyer.validBefore === undefined || BigInt(buyer.validBefore) > BigInt(Math.floor(Date.now() / 1000));
  }
  const key = await deps.store.getApiKeyByHash(buyer.keyHash);
  return !!key && !key.disabled && key.quotaUsed < key.quotaLimit;
}

export async function finishObservation(
  deps: GatewayDependencies, work: ObservationWork, verified: VerifiedObservation, save: Progress, queued = false,
): Promise<Response> {
  const { job, selected, observationId, buyer } = work;
  const { envelope, decoded, observedAtMs, proverMs } = verified;
  const { header } = decoded;
  try {
    checkLiveFreshness(selected.policy, header, {
      timestampMs: observedAtMs, validFromMs: envelope.validFromMs, validUntilMs: envelope.validUntilMs,
    }, {
      nowMs: (deps.nowMs ?? Date.now)(), maxAgeMs: deps.maxObservationAgeMs ?? ZK_MAX_AGE_MS,
      maxSkewMs: deps.maxClockSkewMs ?? 5_000,
    });
  } catch {
    return failObservation(job, save, { stage: "proof", code: "expiry", message: "The proof expired before delivery." }, 502);
  }
  const observation: ObservationDetail = {
    observationId, feedName: selected.feedName, feedId: header.feedId,
    policyHash: header.policyHash, requestHash: header.requestHash, caBundleHash: header.caBundleHash,
    observedAtMs, sourceTimestampMs: header.sourceTimestampMs,
    evidenceKind: envelope.evidenceKind, profileId: envelope.profileId, protocolVersion: envelope.protocolVersion,
    decoded: decoded.values, receipt: null, createdAtMs: Date.now(),
    r2Key: `observations/${observationId}.json`, evidence: envelope,
    // Snapshot inline and admin-managed custom policies in R2 so later admin edits or deletions never break archive replay.
    ...(selected.feedName === null || selected.source === "custom" ? { policy: selected.policy } : {}),
  };
  const headers = new Headers();
  if (buyer.mode === "api-key") {
    observation.receipt = { protocol: "api-key", status: "quota_used" };
    let remaining: number | null;
    try {
      markStep(job, "archived_r2", "running");
      await save(job);
      remaining = await deps.store.completeApiKeyObservation(buyer.keyHash, observation);
    } catch {
      return failObservation(job, save, { stage: "archive", code: "archive_failed", message: "The gateway could not save the evidence." }, 502);
    }
    if (remaining === null) return failObservation(job, save, { stage: "auth", code: "quota_exceeded", message: "The API key has no remaining quota." }, 429);
    headers.set("X-RateLimit-Remaining", String(remaining));
    headers.set("X-RateLimit-Limit", String(buyer.quotaLimit));
    markStep(job, "archived_r2", "ok");
    markStep(job, "payment_settled", "ok", "Quota used in the archive transaction.");
    job.observationId = observationId;
    job.status = "completed";
    await save(job);
    return json(job, makeResponse(job, observation, decoded, proverMs), 200, headers);
  }

  const activeRuntime = await getDepsRuntime(deps);
  const gate = activeRuntime.paymentGate ?? deps.paymentGate;
  if (!gate || !await eligibleForProof(deps, work)) {
    return failObservation(job, save, { stage: "payment", code: "payment_expired", message: "The payment authorization expired or is unavailable." }, 402);
  }
  const nowMs = (deps.nowMs ?? Date.now)();
  const provisional: PurchaseRecord = {
    purchaseId: buyer.purchaseId, payer: buyer.payer, protocol: buyer.mode, amount: buyer.amount,
    asset: gate.network.symbol,
    txHash: null, receipt: null, observationId, status: "reserved", createdAtMs: nowMs,
  };
  if (!await deps.claimPurchase(provisional, {
    staleBeforeMs: nowMs - PURCHASE_RESERVATION_TTL_MS,
    reclaimReserved: queued,
  })) {
    return failObservation(job, save, { stage: "payment", code: "purchase_pending", message: "A request already uses this paid credential." }, 409, null);
  }
  try {
    markStep(job, "archived_r2", "running");
    await save(job);
    await deps.store.saveObservation(observation);
    await deps.store.upsertPurchase({ ...provisional, status: "pending" });
  } catch {
    await deps.store.upsertPurchase({ ...provisional, status: "failed" }).catch(() => {});
    return failObservation(job, save, { stage: "archive", code: "archive_failed", message: "The gateway could not save the evidence." }, 502);
  }
  const settling: PurchaseRecord = { ...provisional, status: "pending" };
  markStep(job, "archived_r2", "ok");
  job.observationId = observationId;
  markStep(job, "payment_settled", "running");
  await save(job);
  const request = new Request(buyer.url, {
    method: "POST", headers: { [buyer.mode === "x402" ? "PAYMENT-SIGNATURE" : "Authorization"]: buyer.credential },
  });
  const unknown = () => failObservation(job, save, {
    stage: "payment", code: "settlement_unknown", message: "The gateway could not confirm whether the payment settled.",
  }, 502, null);
  let settlement;
  try {
    settlement = await gate.settleMppx(request, buyer, { payer: buyer.payer, protocol: buyer.mode, purchaseId: buyer.purchaseId });
  } catch {
    return unknown();
  }
  if (!settlement.ok) {
    if (settlement.outcome === "unknown") {
      return unknown();
    }
    await deps.store.upsertPurchase({ ...settling, status: "failed" });
    return failObservation(job, save, { stage: "payment", code: "settlement_rejected", message: "The payment did not settle." }, 402, false, settlement.response);
  }
  observation.receipt = settlement.receipt;
  const purchase: PurchaseRecord = { ...settling, txHash: settlement.receipt.reference ?? null, receipt: settlement.receipt, status: "settled" };
  const persist = () => deps.recordSettledPurchase
    ? deps.recordSettledPurchase(purchase, observation)
    : deps.saveObservationReceipt
      ? deps.store.upsertPurchase(purchase).then(() => deps.saveObservationReceipt!(observation))
      : deps.store.recordSettledPurchase(purchase, observation);
  try {
    await persist();
  } catch {
    try {
      await persist();
    } catch {
      if (queued) {
        return failObservation(job, save, {
          stage: "payment", code: "settlement_record_pending",
          message: "Payment settled but the receipt could not be recorded. Retry the same authorization.",
        }, 502, true);
      }
      // A connected caller can still receive the proof and the confirmed receipt.
      console.error("Could not save a settled purchase receipt.", purchase.purchaseId);
    }
  }
  markStep(job, "payment_settled", "ok");
  job.status = "completed";
  await save(job);
  return settlement.withReceipt(json(job, makeResponse(job, observation, decoded, proverMs)));
}
