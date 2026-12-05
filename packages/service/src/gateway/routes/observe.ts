import type { Hono } from "hono";

import { buildReconciledReceipt, checkAuth, verifyEip3009CredentialSignature } from "../../payments/index.ts";
import type { PaymentQuote } from "../../payments/index.ts";
import {
  AWS_NITRO_ROOT_PEM, bytesToHex, checkLiveFreshness, checkObservationTime, decodeCanonicalPayload,
  extractCanonicalPayloadB64, findFeedByName, resolveRequestAndHash, sha256Hex, validateAndHashPolicy,
  verifyNitroAttestationDoc,
} from "../../protocol/index.ts";
import { BUNDLED_MEASUREMENTS } from "../../protocol/catalog.generated.ts";
import type {
  DecodedObservation, FeedPolicy, JobRecord, JobStepName, JobStepStatus, ObservationDetail,
  ObserveFailure, ObserveGatewayResponse, PaymentReceiptSummary,
  ProverObserveEnvelope, ProverObserveRequest, PurchaseRecord,
} from "../../types.ts";
import { isHash, isObject, JOB_HEADER, RAW_EVIDENCE, readJsonBody } from "../app.ts";
import type { GatewayDependencies } from "../app.ts";

const steps: ReadonlyArray<readonly [JobStepName, string]> = [
  ["auth_checked", "Check authorization"],
  ["cache_checked", "Check prover cache"],
  ["prover_dispatched", "Send request to the prover"],
  ["enclave_observed", "Decode observation"],
  ["archived_r2", "Save observation"],
  ["payment_settled", "Settle payment or use quota"],
];

export async function resolvePolicy(input: Record<string, unknown>) {
  if (input["feed"] !== undefined && input["policy"] === undefined) {
    if (typeof input["feed"] !== "string" || input["feed"].length === 0) {
      throw new Error("Feed must be a nonempty catalog name.");
    }
    const entry = await findFeedByName(input["feed"]);
    if (!entry) throw new Error("The feed does not exist in the catalog.");
    return { feedName: entry.name, policy: entry.policy, policyHash: entry.policyHash, requestHash: entry.requestHash };
  }
  if (input["feed"] === undefined && input["policy"] !== undefined) {
    const { policy, policyHash } = await validateAndHashPolicy(input["policy"]);
    const { requestHash } = await resolveRequestAndHash(policy);
    return { feedName: null, policy, policyHash, requestHash };
  }
  throw new Error("Specify one feed or one inline policy.");
}

async function parseObserve(value: unknown, pricing: Record<string, string>, defaultChallenge?: string) {
  if (!isObject(value)) throw new Error("The request must be a JSON object.");
  const evidenceKind = value["evidenceKind"] === undefined ? RAW_EVIDENCE : value["evidenceKind"];
  if (typeof evidenceKind !== "string" || !Object.hasOwn(pricing, evidenceKind)) {
    throw new Error("The evidence kind is not available.");
  }
  const parsed: ProverObserveRequest = { evidenceKind };
  for (const key of ["challenge", "expectedPolicyHash", "expectedCaHash"] as const) {
    const field = value[key];
    if (field === undefined) continue;
    if (!isHash(field)) throw new Error(`${key} must contain 64 lowercase hexadecimal characters.`);
    if (key === "challenge" && field === "0".repeat(64)) {
      throw new Error("challenge must be non-zero.");
    }
    parsed[key] = field;
  }
  const caDate = value["caDate"];
  if (caDate !== undefined) {
    if (typeof caDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(caDate) ||
      Number.isNaN(Date.parse(caDate)) || new Date(caDate).toISOString().slice(0, 10) !== caDate) {
      throw new Error("caDate must be a valid date in YYYY-MM-DD format.");
    }
    parsed.caDate = caDate;
  }
  if (parsed.challenge === undefined) {
    parsed.challenge = defaultChallenge ?? generateFreshChallenge();
  }
  const resolved = await resolvePolicy(value);
  if (parsed.expectedPolicyHash !== undefined && parsed.expectedPolicyHash !== resolved.policyHash) {
    throw new Error("The expected policy hash does not match the selected policy.");
  }
  if (resolved.feedName !== null) parsed.feed = resolved.feedName;
  else parsed.policy = resolved.policy;
  // Make the prover reject an outdated feed catalog before it starts the observation.
  parsed.expectedPolicyHash = resolved.policyHash;
  return { ...resolved, request: parsed, evidenceKind };
}

function generateFreshChallenge(): string {
  const random = new Uint8Array(32);
  do {
    crypto.getRandomValues(random);
  } while (random.every((b) => b === 0));
  return bytesToHex(random);
}

function decodeEvidence(envelope: ProverObserveEnvelope, policy: FeedPolicy) {
  const payload = extractCanonicalPayloadB64(envelope);
  if (!payload) throw new Error("The evidence does not contain a canonical payload.");
  return decodeCanonicalPayload(payload, policy.output);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : "The request is invalid.";
}

async function authenticateEvidence(
  envelope: ProverObserveEnvelope,
  policy: FeedPolicy,
  decoded: DecodedObservation,
  deps: GatewayDependencies,
): Promise<number> {
  const expectedPcrs = deps.nitroTrust?.expectedPcrs ?? [
    BUNDLED_MEASUREMENTS.Measurements.PCR0,
    BUNDLED_MEASUREMENTS.Measurements.PCR1,
    BUNDLED_MEASUREMENTS.Measurements.PCR2,
  ];
  const trustedRootPem = deps.nitroTrust?.rootPem ?? AWS_NITRO_ROOT_PEM;
  const trustedCaHashes = deps.nitroTrust?.trustedCaHashes;
  if (trustedCaHashes && trustedCaHashes.length > 0 && !trustedCaHashes.includes(decoded.header.caBundleHash)) {
    throw new Error("The observation HTTPS CA digest is not trusted.");
  }
  const freshness = {
    nowMs: (deps.nowMs ?? Date.now)(),
    maxAgeMs: deps.maxObservationAgeMs ?? 60_000,
    maxSkewMs: deps.maxClockSkewMs ?? 5_000,
  };

  const attestationDoc = envelope.attestationDoc ?? envelope.rawEvidence?.attestationDoc;
  if (envelope.evidenceKind === RAW_EVIDENCE) {
    if (!attestationDoc) throw new Error("The Nitro evidence has no attestation document.");
    const verified = await verifyNitroAttestationDoc(attestationDoc, {
      trustedRootPem,
      expectedPcrs,
      expectedUserDataHex: decoded.observationDigest,
    });
    checkObservationTime(policy, decoded.header, verified.timestampMs);
    checkLiveFreshness(policy, decoded.header, verified, freshness);
    return verified.timestampMs;
  }

  if (!deps.verifyZkEvidence) {
    throw new Error("ZK evidence verification is not configured on this gateway.");
  }
  await deps.verifyZkEvidence(envelope, decoded, policy);
  if (attestationDoc) {
    const verified = await verifyNitroAttestationDoc(attestationDoc, {
      trustedRootPem,
      expectedPcrs,
      expectedUserDataHex: decoded.observationDigest,
    });
    checkObservationTime(policy, decoded.header, verified.timestampMs);
    checkLiveFreshness(policy, decoded.header, verified, freshness);
    return verified.timestampMs;
  }
  return freshness.nowMs;
}

function makeResponse(
  job: JobRecord,
  observation: ObservationDetail,
  decoded: DecodedObservation,
  proverMs: number,
  cachedPurchase = false,
): ObserveGatewayResponse {
  const { header, values, formatted, observationDigest } = decoded;
  return {
    jobId: job.jobId,
    observationId: observation.observationId,
    feedName: observation.feedName,
    evidenceKind: observation.evidenceKind,
    profileId: observation.profileId,
    protocolVersion: observation.protocolVersion,
    observedAtMs: observation.observedAtMs,
    header,
    decoded: values,
    formatted,
    commitments: {
      feedId: header.feedId,
      policyHash: header.policyHash,
      requestHash: header.requestHash,
      caBundleHash: header.caBundleHash,
      observationDigest,
      challenge: header.challenge,
    },
    evidence: observation.evidence,
    ...(typeof observation.evidence.evmCalldata === "string" ? { evmCalldata: observation.evidence.evmCalldata } : {}),
    receipt: observation.receipt,
    steps: job.steps,
    timings: { totalMs: Date.now() - job.createdAtMs, proverMs },
    ...(cachedPurchase ? { cachedPurchase: true } : {}),
  };
}

const CLIENT_JOB_ID_RE = /^job_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function registerObserveRoute(app: Hono, deps: GatewayDependencies): void {
  app.post("/v1/observe", async (c) => {
    const started = Date.now();
    const proposedJobId = c.req.query("jobId");
    const job: JobRecord = {
      jobId: "job_" + crypto.randomUUID(),
      createdAtMs: started,
      updatedAtMs: started,
      authMode: "unauthenticated",
      feedName: null,
      policyHash: null,
      evidenceKind: RAW_EVIDENCE,
      status: "running",
      steps: steps.map(([name, label]) => ({ name, label, status: "pending" })),
      observationId: null,
      error: null,
    };
    c.header(JOB_HEADER, job.jobId);
    c.header("Cache-Control", "no-store");

    let adoptedClientJobId = false;
    let jobIdLocked = false;
    let jobCreated = false;

    async function adoptProposedJobId() {
      if (jobIdLocked || jobCreated) return;
      jobIdLocked = true;
      if (proposedJobId && CLIENT_JOB_ID_RE.test(proposedJobId) &&
        (await deps.store.getJob(proposedJobId).catch(() => undefined)) === null) {
        job.jobId = proposedJobId;
        adoptedClientJobId = true;
        c.header(JOB_HEADER, job.jobId);
      }
    }

    async function saveJob() {
      job.updatedAtMs = Date.now();
      if (jobCreated) await deps.store.updateJob(job);
      else {
        try {
          await deps.store.createJob(job);
        } catch (error) {
          if (!adoptedClientJobId) throw error;
          // Another request claimed the proposed ID concurrently; assign a fresh server ID.
          job.jobId = "job_" + crypto.randomUUID();
          c.header(JOB_HEADER, job.jobId);
          await deps.store.createJob(job);
        }
        jobCreated = true;
      }
    }

    function setStep(name: JobStepName, status: JobStepStatus, detail?: string) {
      const step = job.steps.find((item) => item.name === name);
      if (!step) return;
      const now = Date.now();
      step.status = status;
      step.startedAtMs ??= now;
      if (status !== "running") {
        step.finishedAtMs = now;
        step.durationMs = now - step.startedAtMs;
      }
      if (detail !== undefined) step.detail = detail;
    }

    let activeStep: JobStepName = "auth_checked";
    let charged: boolean | undefined = false;
    async function startStep(name: JobStepName) {
      activeStep = name;
      setStep(name, "running");
      await saveJob().catch(() => {});
    }

    async function fail(error: ObserveFailure, status: 400 | 401 | 402 | 409 | 429 | 501 | 502 | 503 | 504, response?: Response) {
      job.status = "failed";
      job.error = { ...error, ...(charged === undefined ? {} : { charged }) };
      setStep(activeStep, "failed");
      for (const step of job.steps) {
        if (step.status === "pending") step.status = "skipped";
      }
      await saveJob().catch(() => {});
      if (response) return c.newResponse(response.body, response);
      return c.json(job.error, status);
    }

    try {
      let selected: Awaited<ReturnType<typeof parseObserve>>;
      let raw: string;
      try {
        const body = await readJsonBody(c.req.raw, { integerTokensOnly: true });
        raw = body.raw;
        selected = await parseObserve(body.value, deps.pricing, deps.defaultChallenge);
      } catch (error) {
        return await fail({ stage: "input", code: "invalid_request", message: message(error) }, 400);
      }

      job.feedName = selected.feedName;
      job.policyHash = selected.policyHash;
      job.evidenceKind = selected.evidenceKind;
      if (selected.evidenceKind !== RAW_EVIDENCE && !deps.verifyZkEvidence) {
        return await fail({
          stage: "proof",
          code: "unsupported_evidence",
          message: "ZK evidence verification is not configured on this gateway.",
        }, 501);
      }
      activeStep = "auth_checked";
      setStep("auth_checked", "running");
      const result = await checkAuth(c.req.raw, deps.store);
      if (!result.ok) {
        job.authMode = "api-key";
        return await fail(result.error, result.status);
      }
      const auth = result.auth;
      job.authMode = auth.mode;

      let paid: (PaymentQuote & { payer: string; protocol: "mpp" | "x402"; purchaseId: string; request: Request }) | undefined;
      let observationId = "obs_" + crypto.randomUUID();
      if (auth.mode === "api-key") {
        await adoptProposedJobId();
        await saveJob().catch(() => {});
      } else {
        if (!deps.paymentGate) {
          return await fail({ stage: "auth", code: "payments_unavailable", message: "Use a valid API key." }, 401);
        }
        const amount = deps.pricing[selected.evidenceKind];
        if (amount === undefined) throw new Error("The evidence kind has no price.");
        const quote = { amount, requestHash: await sha256Hex(raw) };
        const headers = new Headers(c.req.raw.headers);
        if (auth.mode === "x402") headers.delete("Authorization");
        const paymentRequest = new Request(c.req.url, { method: c.req.method, headers });

        if (auth.mode !== "unauthenticated") {
          observationId = "obs_" + await sha256Hex(auth.purchaseId + ":" + quote.requestHash);
          const purchase = await deps.store.getPurchase(auth.purchaseId);
          const validSignature = purchase !== null && (purchase.status === "settled" || purchase.status === "pending")
            ? Boolean(auth.authorization && auth.signature &&
                await verifyEip3009CredentialSignature(auth.authorization, auth.signature))
            : false;

          if (purchase && validSignature && purchase.status === "settled") {
            if (purchase.observationId !== observationId || !purchase.receipt) {
              return await fail({
                stage: "payment", code: "purchase_conflict",
                message: "The paid credential belongs to a different request.",
              }, 409);
            }
            charged = true;
            await adoptProposedJobId();
            const archived = await deps.store.getObservation(observationId);
            if (!archived) throw new Error("The archive could not load the paid observation.");
            const decoded = await decodeEvidence(archived.evidence, selected.policy);
            const restored = { ...archived, receipt: purchase.receipt };
            if (!archived.receipt) {
              await (deps.recordSettledPurchase
                ? deps.recordSettledPurchase(purchase, restored)
                : deps.saveObservationReceipt?.(restored) ?? deps.store.recordSettledPurchase(purchase, restored)).catch(() => {});
            }
            job.observationId = archived.observationId;
            job.status = "completed";
            setStep("auth_checked", "ok");
            for (const step of job.steps) {
              if (step.status === "pending") step.status = "skipped";
            }
            await saveJob().catch(() => {});
            const { headerName, headerValue } = purchase.receipt;
            if (headerName && headerValue) c.header(headerName, headerValue);
            if ("mppHeaderValue" in purchase.receipt && typeof purchase.receipt.mppHeaderValue === "string") {
              c.header("Payment-Receipt", purchase.receipt.mppHeaderValue);
            }
            return c.json(makeResponse(job, restored, decoded, 0, true));
          }

          if (purchase && validSignature && purchase.status === "pending") {
            if (purchase.observationId !== observationId) {
              return await fail({
                stage: "payment", code: "purchase_conflict",
                message: "The paid credential belongs to a different request.",
              }, 409);
            }
            if (deps.paymentGate.checkSettled && auth.authorization) {
              const settledOnChain = await deps.paymentGate
                .checkSettled({
                  from: auth.authorization.from,
                  to: auth.authorization.to,
                  value: auth.authorization.value,
                  nonce: auth.authorization.nonce,
                  amount: purchase.amount,
                })
                .catch(() => null);
              if (settledOnChain) {
                const archived = await deps.store.getObservation(observationId);
                if (archived) {
                  const reconciledReceipt = buildReconciledReceipt({
                    protocol: auth.mode,
                    amount: purchase.amount,
                    asset: purchase.asset ?? "USDC",
                    payer: auth.authorization.from,
                    purchaseId: purchase.purchaseId,
                    transaction: settledOnChain.transaction,
                  });
                  const reconciledPurchase: PurchaseRecord = {
                    ...purchase,
                    txHash: settledOnChain.transaction,
                    receipt: reconciledReceipt,
                    status: "settled",
                  };
                  const updatedObservation: ObservationDetail = { ...archived, receipt: reconciledReceipt };
                  charged = true;
                  try {
                    await (deps.recordSettledPurchase
                      ? deps.recordSettledPurchase(reconciledPurchase, updatedObservation)
                      : deps.saveObservationReceipt
                        ? deps.store.upsertPurchase(reconciledPurchase).then(() => deps.saveObservationReceipt!(updatedObservation))
                        : deps.store.recordSettledPurchase(reconciledPurchase, updatedObservation));
                  } catch {
                    return await fail({
                      stage: "archive",
                      code: "archive_failed",
                      message: "The gateway could not persist the settled purchase.",
                    }, 502);
                  }
                  await adoptProposedJobId();
                  const decoded = await decodeEvidence(archived.evidence, selected.policy);
                  job.observationId = archived.observationId;
                  job.status = "completed";
                  setStep("auth_checked", "ok");
                  for (const step of job.steps) {
                    if (step.status === "pending") step.status = "skipped";
                  }
                  await saveJob().catch(() => {});
                  if (reconciledReceipt.headerName && reconciledReceipt.headerValue) {
                    c.header(reconciledReceipt.headerName, reconciledReceipt.headerValue);
                  }
                  if (reconciledReceipt.mppHeaderValue) {
                    c.header("Payment-Receipt", reconciledReceipt.mppHeaderValue);
                  }
                  return c.json(makeResponse(job, updatedObservation, decoded, 0, true));
                }
              }
            }
            charged = undefined;
            return await fail({
              stage: "payment", code: "purchase_pending",
              message: "The gateway has not confirmed the outcome of this payment.",
            }, 409);
          }
        }

        const precheck = await deps.paymentGate.precheckMppx(paymentRequest, quote);
        if (!precheck.ok) {
          return await fail({ stage: "auth", code: "payment_required", message: "The request needs a valid payment." },
            402, precheck.response);
        }
        if (auth.mode === "unauthenticated") {
          throw new Error("The payment did not identify a credential.");
        }
        paid = {
          ...quote, protocol: auth.mode, purchaseId: auth.purchaseId,
          payer: precheck.payer, request: paymentRequest,
        };
        await adoptProposedJobId();
        await saveJob().catch(() => {});
      }
      setStep("auth_checked", "ok");

      await startStep("cache_checked");
      let request = selected.request;
      if (deps.cacheAdapter.name === "noop") {
        setStep("cache_checked", "skipped", "No prover cache is configured.");
      } else {
        try {
          const health = await deps.prover.health();
          request = await deps.cacheAdapter.enrichObserveRequest({ ...request }, health, deps.store);
          setStep("cache_checked", "ok");
        } catch {
          setStep("cache_checked", "skipped", "The prover cache is unavailable.");
        }
      }

      await startStep("prover_dispatched");
      const proverResult = await deps.prover.observe(request, { signal: c.req.raw.signal });
      const proverMs = proverResult.durationMs;
      if (!proverResult.ok) {
        const { httpStatus, failure } = proverResult;
        switch (httpStatus) {
          case 400: case 429: case 501: case 502: case 503: case 504:
            return await fail(failure, httpStatus);
          default:
            return await fail({ ...failure, upstreamStatus: failure.upstreamStatus ?? httpStatus }, 502);
        }
      }
      setStep("prover_dispatched", "ok");
      await startStep("enclave_observed");

      const envelope = proverResult.envelope;
      let decoded: DecodedObservation;
      let observedAtMs: number;
      try {
        if (envelope.evidenceKind !== selected.evidenceKind) throw new Error("The evidence kind does not match.");
        decoded = await decodeEvidence(envelope, selected.policy);
        const { header } = decoded;
        if (envelope.protocolVersion !== undefined && envelope.protocolVersion !== header.version) {
          throw new Error("The evidence version does not match the payload.");
        }
        if (header.feedId !== selected.policy.feedId || header.policyHash !== selected.policyHash ||
          header.requestHash !== selected.requestHash ||
          header.challenge !== (selected.request.challenge ?? "0".repeat(64)) ||
          (selected.request.expectedCaHash !== undefined && header.caBundleHash !== selected.request.expectedCaHash)) {
          throw new Error("The payload commitments do not match the request.");
        }
        observedAtMs = await authenticateEvidence(envelope, selected.policy, decoded, deps);
      } catch (error) {
        return await fail({ stage: "proof", code: "invalid_evidence", message: message(error) }, 502);
      }
      setStep("enclave_observed", "ok");

      const { header } = decoded;
      const observation: ObservationDetail = {
        observationId,
        feedName: selected.feedName,
        feedId: header.feedId,
        policyHash: header.policyHash,
        requestHash: header.requestHash,
        caBundleHash: header.caBundleHash,
        observedAtMs,
        sourceTimestampMs: header.sourceTimestampMs,
        evidenceKind: envelope.evidenceKind,
        profileId: typeof envelope.profileId === "string" ? envelope.profileId : null,
        protocolVersion: envelope.protocolVersion ?? header.version,
        decoded: decoded.values,
        receipt: null,
        createdAtMs: Date.now(),
        r2Key: `observations/${observationId}.json`,
        evidence: envelope,
        ...(selected.feedName === null ? { policy: selected.policy } : {}),
      };

      let withReceipt: ((response: Response) => Response) | undefined;
      if (auth.mode === "api-key") {
        const receipt: PaymentReceiptSummary = { protocol: "api-key", status: "quota_used" };
        observation.receipt = receipt;
        let remaining: number | null;
        try {
          await startStep("archived_r2");
          remaining = await deps.store.completeApiKeyObservation(auth.key.keyHash, observation);
        } catch {
          return await fail({ stage: "archive", code: "archive_failed", message: "The gateway could not save the evidence." }, 502);
        }
        if (remaining === null) {
          return await fail({ stage: "auth", code: "quota_exceeded", message: "The API key has no remaining quota." }, 429);
        }
        charged = true;
        job.observationId = observation.observationId;
        setStep("archived_r2", "ok");
        setStep("payment_settled", "ok");
        c.header("X-RateLimit-Remaining", String(remaining));
        c.header("X-RateLimit-Limit", String(auth.key.quotaLimit));
        await deps.cacheAdapter.ingestObserveResponse(envelope, deps.store).catch(() => {});
        job.status = "completed";
        await saveJob().catch(() => {});
        return c.json(makeResponse(job, observation, decoded, proverMs));
      }

      // Acquire the purchase before using its deterministic archive ID. Otherwise a
      // concurrent retry could overwrite the observation just before settlement.
      const provisional: PurchaseRecord | undefined = paid ? {
        purchaseId: paid.purchaseId,
        payer: paid.payer,
        protocol: paid.protocol,
        amount: paid.amount,
        asset: "USDC",
        txHash: null,
        receipt: null,
        observationId,
        status: "pending",
        createdAtMs: Date.now(),
      } : undefined;
      if (provisional && !await deps.claimPurchase(provisional)) {
        charged = undefined;
        return await fail({
          stage: "payment", code: "purchase_pending", message: "A request already uses this paid credential.",
        }, 409);
      }

      try {
        await startStep("archived_r2");
        await deps.store.saveObservation(observation);
      } catch {
        if (provisional) await deps.store.upsertPurchase({ ...provisional, status: "failed" }).catch(() => {});
        return await fail({ stage: "archive", code: "archive_failed", message: "The gateway could not save the evidence." }, 502);
      }
      job.observationId = observation.observationId;
      setStep("archived_r2", "ok");
      // A cache update is optional. The archive and the payment do not depend on it.
      await deps.cacheAdapter.ingestObserveResponse(envelope, deps.store).catch(() => {});

      await startStep("payment_settled");
      if (paid && provisional && deps.paymentGate) {
        charged = undefined;
        const settlement = await deps.paymentGate.settleMppx(paid.request, paid, paid);
        if (!settlement.ok) {
          if (settlement.outcome === "unknown") {
            return await fail({
              stage: "payment", code: "settlement_unknown",
              message: "The gateway could not confirm whether the payment settled.",
            }, 502);
          }
          charged = false;
          await deps.store.upsertPurchase({ ...provisional, status: "failed" });
          return await fail({ stage: "payment", code: "settlement_rejected", message: "The payment did not settle." },
            402, settlement.response);
        }
        charged = true;
        observation.receipt = settlement.receipt;
        withReceipt = settlement.withReceipt;
        const settledPurchase: PurchaseRecord = {
          ...provisional,
          txHash: settlement.receipt.reference ?? null,
          receipt: settlement.receipt,
          status: "settled",
        };
        const persistSettled = () => deps.recordSettledPurchase
          ? deps.recordSettledPurchase(settledPurchase, observation)
          : deps.saveObservationReceipt
            ? deps.store.upsertPurchase(settledPurchase).then(() => deps.saveObservationReceipt!(observation))
            : deps.store.recordSettledPurchase(settledPurchase, observation);
        try {
          await persistSettled();
        } catch {
          await persistSettled().catch((err) => {
            console.error("Failed persisting settled purchase after facilitator success:", settledPurchase.purchaseId, err);
          });
        }
      }
      setStep("payment_settled", "ok");
      job.status = "completed";
      await saveJob().catch(() => {});
      const response = c.json(makeResponse(job, observation, decoded, proverMs));
      return withReceipt ? withReceipt(response) : response;
    } catch {
      return await fail({
        stage: "gateway", code: "observe_failed", message: "The gateway could not complete the observation.",
      }, 502);
    }
  });
}
