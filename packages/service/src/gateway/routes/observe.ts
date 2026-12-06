import { checkCaWindow } from "../../protocol/statement.ts";
import type { Hono } from "hono";

import { buildReconciledReceipt, checkAuth, verifyEip3009CredentialSignature } from "../../payments/index.ts";
import { ZK_EVIDENCE, ZK_MAX_AGE_MS } from "../../prover/zk.ts";
import type { ProofEnvelope } from "../../prover/zk.ts";
import {
  bytesToHex, canonicalJson, checkLiveFreshness, checkObservationTime,
  findFeedByName, resolveRequestAndHash, sha256Hex, validateAndHashPolicy,
} from "../../protocol/index.ts";
import { observationStatement, publicFields } from "../../protocol/statement.ts";
import { VARIANT_CONFIG } from "../../config/variant.generated.ts";
import type {
  DecodedObservation, FeedPolicy, JobRecord, JobStepName, JobStepStatus, ObservationDetail,
  ObserveFailure, ObserveGatewayResponse,
  ProverObserveRequest, PurchaseRecord,
} from "../../types.ts";
import { getDepsRuntime, isHash, isObject, JOB_HEADER, readJsonBody } from "../app.ts";
import type { GatewayDependencies } from "../app.ts";

import {
  failObservation, finishObservation, markStep, observationSteps, ObservationError, proveObservation,
  PURCHASE_RESERVATION_TTL_MS,
} from "../observation-work.ts";
import type { ObservationBuyer, ObservationWork, SelectedObservation } from "../observation-work.ts";

export async function resolvePolicy(
  input: Record<string, unknown>,
  deps?: Pick<GatewayDependencies, "store">,
  allowInline = true,
) {
  if (input["feed"] !== undefined && input["policy"] === undefined) {
    if (typeof input["feed"] !== "string" || input["feed"].length === 0) {
      throw new Error("Feed must be a nonempty catalog name.");
    }
    const entry = await findFeedByName(input["feed"], deps?.store);
    if (!entry) throw new Error("The feed does not exist in the catalog.");
    return {
      feedName: entry.name,
      policy: entry.policy,
      policyHash: entry.policyHash,
      requestHash: entry.requestHash,
      source: entry.source ?? "bundled",
    };
  }
  if (input["feed"] === undefined && input["policy"] !== undefined) {
    if (!allowInline) throw new Error("Inline custom policies are disabled by gateway policy.");
    const { policy, policyHash } = await validateAndHashPolicy(input["policy"]);
    const { requestHash } = await resolveRequestAndHash(policy);
    return { feedName: null, policy, policyHash, requestHash, source: "inline" as const };
  }
  throw new Error("Specify one feed or one inline policy.");
}

const PEM_CERT_RE = /-----BEGIN CERTIFICATE-----[\r\n]+[\s\S]+?-----END CERTIFICATE-----/g;
const MAX_CUSTOM_CA_PEM_BYTES = 384 * 1024;

function validateCustomCaPem(pem: string): void {
  if (new TextEncoder().encode(pem).byteLength > MAX_CUSTOM_CA_PEM_BYTES) {
    throw new Error("caPem exceeds the 384 KiB size limit.");
  }
  const beginCount = (pem.match(/-----BEGIN [^-]+-----/g) ?? []).length;
  const endCount = (pem.match(/-----END [^-]+-----/g) ?? []).length;
  const blocks = pem.match(PEM_CERT_RE) ?? [];
  if (blocks.length === 0 || blocks.length !== beginCount || beginCount !== endCount) {
    throw new Error("caPem must contain one or more valid PEM CERTIFICATE blocks.");
  }
}

async function parseObserve(
  value: unknown,
  deps: GatewayDependencies,
  allowInline: boolean,
): Promise<SelectedObservation> {
  if (!isObject(value)) throw new Error("The request must be a JSON object.");
  if (Object.keys(value).some(key=>!["feed","policy","challenge","expectedPolicyHash","expectedCaHash","caDate","caPem","evidenceKind"].includes(key))) throw new Error("Unknown observation request field.");
  const requestedKind = value["evidenceKind"];
  if (requestedKind !== undefined && requestedKind !== ZK_EVIDENCE) {
    throw new Error("Observations require a ZK proof.");
  }
  const parsed: ProverObserveRequest = { evidenceKind: ZK_EVIDENCE };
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
  const caPem = value["caPem"];
  if (caDate !== undefined && caPem !== undefined) {
    throw new Error("Specify either caDate or caPem, not both.");
  }
  if (caDate !== undefined) {
    if (typeof caDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(caDate) ||
      Number.isNaN(Date.parse(caDate)) || new Date(caDate).toISOString().slice(0, 10) !== caDate) {
      throw new Error("caDate must be a valid date in YYYY-MM-DD format.");
    }
    parsed.caDate = caDate;
  }
  let customCaHash: string | undefined;
  if (caPem !== undefined) {
    if (typeof caPem !== "string" || !caPem.trim()) {
      throw new Error("caPem must be a non-empty PEM string.");
    }
    validateCustomCaPem(caPem);
    const pemHash = await sha256Hex(caPem);
    if (parsed.expectedCaHash !== undefined && parsed.expectedCaHash !== pemHash) {
      throw new Error("expectedCaHash does not match the uploaded caPem digest.");
    }
    parsed.caPem = caPem;
    parsed.expectedCaHash = pemHash;
    const trustedCaHashes = deps.nitroTrust?.trustedCaHashes ?? VARIANT_CONFIG.trustedCaHashes;
    if (!trustedCaHashes.includes(pemHash)) {
      customCaHash = pemHash;
    }
  }
  if (parsed.challenge === undefined) {
    parsed.challenge = deps.defaultChallenge ?? generateFreshChallenge();
  }
  const resolved = await resolvePolicy(value, deps, allowInline);
  if (parsed.expectedPolicyHash !== undefined && parsed.expectedPolicyHash !== resolved.policyHash) {
    throw new Error("The expected policy hash does not match the selected policy.");
  }
  // Always dispatch the validated policy JSON inline so Admin Panel feed edits work immediately without syncing EC2.
  parsed.policy = resolved.policy;
  // Make the prover reject any policy drift before it starts the observation.
  parsed.expectedPolicyHash = resolved.policyHash;
  return { ...resolved, request: parsed, evidenceKind: ZK_EVIDENCE, ...(customCaHash ? { customCaHash } : {}) };
}

function generateFreshChallenge(): string {
  const random = new Uint8Array(32);
  do {
    crypto.getRandomValues(random);
  } while (random.every((b) => b === 0));
  return bytesToHex(random);
}

export async function decodeEvidence(envelope: ProofEnvelope, policy: FeedPolicy, ca: string) {
  return (await observationStatement(envelope, policy, ca)).decoded;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : "The request is invalid.";
}

export async function verifyObservationEvidence(
  envelope: ProofEnvelope,
  policy: FeedPolicy,
  decoded: DecodedObservation,
  deps: GatewayDependencies,
  historical = false,
  signal?: AbortSignal,
  customCaHash?: string,
): Promise<number> {
  const trustedCaHashes = deps.nitroTrust?.trustedCaHashes ?? VARIANT_CONFIG.trustedCaHashes;
  const usingCustomCa = customCaHash !== undefined && decoded.header.caBundleHash === customCaHash;
  if (!usingCustomCa && !trustedCaHashes.includes(decoded.header.caBundleHash)) {
    throw new Error("Untrusted HTTPS CA.");
  }
  const verified = publicFields(envelope);
  if (!usingCustomCa) {
    checkCaWindow(decoded.header.caBundleHash,decoded.header.startedAtMs,verified.timestampMs,historical ? undefined : (deps.nowMs ?? Date.now)());
  }
  checkObservationTime(policy, decoded.header, verified.timestampMs);
  if (!historical) {
    checkLiveFreshness(policy, decoded.header, verified, {
      nowMs: (deps.nowMs ?? Date.now)(),
      maxAgeMs: deps.maxObservationAgeMs ?? ZK_MAX_AGE_MS,
      maxSkewMs: deps.maxClockSkewMs ?? 5_000,
    });
  }
  await deps.proofs.verify({
    evidence: envelope, policy, caHash: decoded.header.caBundleHash,
    challenge: decoded.header.challenge, historical,
    ...(usingCustomCa ? { customCa: true } : {}),
  }, signal);
  return verified.timestampMs;
}

export function makeResponse(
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
      evidenceKind: ZK_EVIDENCE,
      status: "running",
      steps: observationSteps.map(([name, label]) => ({ name, label, status: "pending" })),
      observationId: null,
      error: null,
    };
    c.header(JOB_HEADER, job.jobId);
    c.header("Cache-Control", "no-store");
    function replyAccepted(jobId: string) {
      c.header(JOB_HEADER, jobId);
      c.header("Retry-After", "2");
      return c.json({ jobId, status: "accepted" }, 202);
    }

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

    const setStep = (name: JobStepName, status: JobStepStatus, detail?: string) => markStep(job, name, status, detail);
    let charged: boolean | undefined = false;

    async function fail(error: ObserveFailure, status: 400 | 401 | 402 | 409 | 429 | 501 | 502 | 503 | 504, response?: Response) {
      job.status = "failed";
      job.error = { ...error, ...(charged === undefined ? {} : { charged }) };
      setStep("auth_checked", "failed");
      for (const step of job.steps) {
        if (step.status === "pending") step.status = "skipped";
      }
      await saveJob().catch(() => {});
      if (response) return c.newResponse(response.body, response);
      return c.json(job.error, status);
    }

    try {
      const { settings, paymentGate } = await getDepsRuntime(deps);
      let selected: Awaited<ReturnType<typeof parseObserve>>;
      let raw: string;
      try {
        const body = await readJsonBody(c.req.raw, { integerTokensOnly: true });
        raw = body.raw;
        selected = await parseObserve(body.value, deps, settings.allowInlinePolicies);
      } catch (error) {
        return await fail({ stage: "input", code: "invalid_request", message: message(error) }, 400);
      }

      job.feedName = selected.feedName;
      job.policyHash = selected.policyHash;
      job.evidenceKind = selected.evidenceKind;
      setStep("auth_checked", "running");
      const authorizationHeader = c.req.raw.headers.get("Authorization");
      const bearerToken = /^Bearer\s+(.+)$/i.exec(authorizationHeader ?? "")?.[1];
      const providedApiKey = c.req.raw.headers.get("x-api-key") ?? bearerToken;
      const isPublicDemoKey = Boolean(
        settings.demoKeyEnabled && deps.demoKey && providedApiKey && providedApiKey === deps.demoKey,
      );

      let buyer: ObservationBuyer;
      let observationId = "obs_" + crypto.randomUUID();
      const bodyHash = await sha256Hex(raw);
      const makeRequestKey = (owner: string) => sha256Hex("nanofetch:queued-request:v1", owner, bodyHash);

      const result = await checkAuth(c.req.raw, deps.store, deps.queue !== undefined);
      if (!result.ok) {
        job.authMode = "api-key";
        if (isPublicDemoKey) {
          if (!settings.auth.apiKey.enabled) {
            return await fail({ stage: "auth", code: "api_key_disabled", message: "API key authentication is disabled." }, 401);
          }
          buyer = { mode: "public" };
        } else {
          return await fail(result.error, result.status);
        }
      } else {
        const auth = result.auth;
        job.authMode = auth.mode;

        if (auth.mode === "api-key") {
          if (!settings.auth.apiKey.enabled) {
            return await fail({ stage: "auth", code: "api_key_disabled", message: "API key authentication is disabled." }, 401);
          }
          if (auth.key.quotaUsed >= auth.key.quotaLimit) {
            if (isPublicDemoKey) {
              buyer = { mode: "public" };
            } else {
              if (deps.queue && proposedJobId && CLIENT_JOB_ID_RE.test(proposedJobId)) {
                const pending = await deps.queue.lookup(await makeRequestKey(auth.key.keyHash + ":" + proposedJobId), true);
                if (pending) return replyAccepted(pending);
              }
              return await fail({ stage: "auth", code: "quota_exceeded", message: "The API key has no remaining quota." }, 429);
            }
          } else {
            buyer = { mode: "api-key", keyHash: auth.key.keyHash, quotaLimit: auth.key.quotaLimit };
          }
        } else if (auth.mode === "unauthenticated" && !authorizationHeader && !paymentGate && settings.demoKeyEnabled && deps.demoKey) {
          buyer = { mode: "public" };
        } else {
          if (!paymentGate) {
            return await fail({ stage: "auth", code: "payments_unavailable", message: "Use a valid API key." }, 401);
          }
          if (auth.mode === "x402" && !paymentGate.protocols.x402) {
            return await fail({ stage: "auth", code: "x402_disabled", message: "x402 payments are disabled." }, 402);
          }
          if (auth.mode === "mpp" && !paymentGate.protocols.mpp) {
            return await fail({ stage: "auth", code: "mpp_disabled", message: "MPP payments are disabled." }, 402);
          }
          const x402Amount = settings.auth.x402.priceUsd;
          const mppAmount = settings.auth.mpp.priceUsd;
          const amount = auth.mode === "x402" ? x402Amount : auth.mode === "mpp" ? mppAmount : (paymentGate.protocols.x402 ? x402Amount : mppAmount);
          const quote = { amount, requestHash: bodyHash, x402Amount, mppAmount };
          const headers = new Headers(c.req.raw.headers);
          if (auth.mode === "x402") headers.delete("Authorization");
          const paymentRequest = new Request(c.req.url, { method: c.req.method, headers });

          if (auth.mode !== "unauthenticated") {
            observationId = "obs_" + await sha256Hex(auth.purchaseId + ":" + quote.requestHash);
            const purchase = await deps.store.getPurchase(auth.purchaseId);
            const validSignature = purchase !== null && (purchase.status === "settled" || purchase.status === "pending" || purchase.status === "reserved")
              ? Boolean(auth.authorization && auth.signature &&
                  await verifyEip3009CredentialSignature(auth.authorization, auth.signature, paymentGate.network))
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
              if (archived?.evidenceKind !== ZK_EVIDENCE) throw new Error("The archive could not load the paid ZK observation.");
              const decoded = await decodeEvidence(deps.proofs.parse(archived.evidence), selected.policy, archived.caBundleHash);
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

            if (purchase && validSignature && purchase.status === "reserved") {
              if (purchase.observationId !== observationId) {
                return await fail({
                  stage: "payment", code: "purchase_conflict",
                  message: "The paid credential belongs to a different request.",
                }, 409);
              }
              if (deps.queue) {
                const pending = await deps.queue.lookup(await makeRequestKey(auth.purchaseId), false);
                if (pending) return replyAccepted(pending);
              }
              const nowMs = (deps.nowMs ?? Date.now)();
              if (nowMs - purchase.createdAtMs < PURCHASE_RESERVATION_TTL_MS) {
                return await fail({
                  stage: "payment", code: "purchase_pending",
                  message: "A request is currently archiving this paid observation. Retry shortly.",
                }, 409);
              }
              // A stale pre-settlement reservation never submitted an on-chain transfer; allow resuming.
            }

            if (purchase && validSignature && purchase.status === "pending") {
              if (purchase.observationId !== observationId) {
                return await fail({
                  stage: "payment", code: "purchase_conflict",
                  message: "The paid credential belongs to a different request.",
                }, 409);
              }
              if (deps.queue) {
                const pending = await deps.queue.lookup(await makeRequestKey(auth.purchaseId), false);
                if (pending) return replyAccepted(pending);
              }
              if (paymentGate.checkSettled && auth.authorization) {
                const settledOnChain = await paymentGate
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
                  if (archived?.evidenceKind === ZK_EVIDENCE) {
                    const reconciledReceipt = buildReconciledReceipt({
                      protocol: auth.mode,
                      amount: purchase.amount,
                      asset: purchase.asset ?? paymentGate.network.symbol,
                      network: paymentGate.network.network,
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
                    const decoded = await decodeEvidence(deps.proofs.parse(archived.evidence), selected.policy, archived.caBundleHash);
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

          const precheck = await paymentGate.precheckMppx(paymentRequest, quote);
          if (!precheck.ok) {
            return await fail({ stage: "auth", code: "payment_required", message: "The request needs a valid payment." },
              402, precheck.response);
          }
          if (auth.mode === "unauthenticated") {
            throw new Error("The payment did not identify a credential.");
          }
          const credential = headers.get(auth.mode === "x402" ? "PAYMENT-SIGNATURE" : "Authorization");
          if (!credential) throw new Error("The payment credential is missing.");
          buyer = {
            ...quote, mode: auth.mode, purchaseId: auth.purchaseId, payer: precheck.payer,
            url: paymentRequest.url, credential,
            ...(auth.authorization ? { validBefore: auth.authorization.validBefore } : {}),
          };
        }
      }
      await adoptProposedJobId();
      setStep("auth_checked", "ok");
      const work: ObservationWork = { job, selected, observationId, buyer };
      if (deps.queue) {
        const owner = buyer.mode === "api-key"
          ? buyer.keyHash + ":" + (proposedJobId && CLIENT_JOB_ID_RE.test(proposedJobId) ? proposedJobId : observationId)
          : buyer.mode === "public"
            ? "public:" + (proposedJobId && CLIENT_JOB_ID_RE.test(proposedJobId) ? proposedJobId : observationId)
            : buyer.purchaseId;
        const requestKey = await makeRequestKey(owner);
        const proofKey = await sha256Hex("nanofetch:queued-proof:v1", canonicalJson({
          request: selected.request, policyHash: selected.policyHash, requestHash: selected.requestHash,
        }));
        try {
          const accepted = await deps.queue.submit({ ...work, requestKey, proofKey });
          if ("full" in accepted) {
            return c.json({ stage: "prover", code: "queue_full", message: "The proof queue is full.", charged: false }, 429);
          }
          return replyAccepted(accepted.jobId);
        } catch {
          return c.json({ stage: "prover", code: "queue_unavailable", message: "The proof queue is unavailable. Retry the same request.", charged: false }, 503);
        }
      }
      markStep(job, "fleet_ready", "skipped");
      await saveJob().catch(() => {});
      const save = async () => { await saveJob().catch(() => {}); };
      let response: Response;
      try {
        const verified = await proveObservation(deps, work, save, c.req.raw.signal);
        response = await finishObservation(deps, work, verified, save);
      } catch (error) {
        response = error instanceof ObservationError
          ? await failObservation(job, save, error.failure, error.status)
          : await failObservation(job, save, { stage: "gateway", code: "observe_failed", message: "The gateway could not complete the observation." }, 502);
      }
      return c.newResponse(response.body, response);
    } catch {
      return await fail({
        stage: "gateway", code: "observe_failed", message: "The gateway could not complete the observation.",
      }, 502);
    }
  });
}
