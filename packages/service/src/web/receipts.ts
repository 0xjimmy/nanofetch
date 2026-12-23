import { exampleObservation } from "@/gateway/fixtures";
import { createNanoFetchClient, hashPolicy, type ErrorResponse, type HistoryPage, type ObservationResult, type ObserveRequest,
  type SessionRecord, type VerificationOutcome } from "@/sdk";
import type { VerifyRequest } from "./verifier.worker";

export type Action = "live" | "history" | "example";

function checkReceipt(worker: Worker, request: VerifyRequest) {
  return new Promise<VerificationOutcome>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("The verifier timed out.")), 10_000);
    worker.onerror = () => {
      clearTimeout(timeout);
      reject(new Error("The browser could not run the verifier."));
    };
    worker.onmessage = ({ data }: MessageEvent<{ id: string; outcome: VerificationOutcome }>) => {
      if (data.id !== request.id) return;
      clearTimeout(timeout);
      resolve(data.outcome);
    };
    worker.postMessage(request);
  });
}

async function purchase(baseUrl: string, action: "live" | "history", input: ObserveRequest, policyHash: string, payment: string) {
  const id = crypto.randomUUID();
  const headers = new Headers({ "Idempotency-Key": id });
  if (payment === "x402") headers.set("Payment-Signature", "mock-" + id);
  else if (payment === "MPP") headers.set("Authorization", "Payment mock-" + id);
  else headers.set("X-API-Key", "mock-local");

  const range = new URLSearchParams({ policyHash, from: "1", to: String(Date.now() + 1), limit: "5" });
  const history = action === "history";
  if (!history) headers.set("Content-Type", "application/json");
  const response = await fetch(new URL(history ? "/v1/history?" + range : "/v1/observe", baseUrl), {
    headers, redirect: "error", ...(!history && { method: "POST", body: JSON.stringify(input) }),
  });
  if (!response.ok) {
    const { error } = await response.json() as ErrorResponse;
    throw new Error(error.code + " · " + error.message);
  }
  if (history) return (await response.json() as HistoryPage).items;
  return [await response.json() as ObservationResult];
}

interface RequestOptions {
  action: Action;
  input: ObserveRequest;
  payment: string;
  verifierUrl: string;
  baseUrl?: string;
}

export async function requestReceipts({ action, input, payment, verifierUrl, baseUrl = location.origin }: RequestOptions) {
  const policyHash = action === "example" ? exampleObservation.request.policyHash : input.policyHash ?? await hashPolicy(input.policy);
  const receipts = action === "example" ? [exampleObservation.result] : await purchase(baseUrl, action, input, policyHash, payment);
  const api = createNanoFetchClient({ baseUrl });
  const sessions = new Map<string, SessionRecord>();
  const worker = new Worker(verifierUrl, { type: "module" });
  const rows = [];
  try {
    for (const result of receipts) {
      const session = sessions.get(result.keyHash) ?? await api.getSession(result.keyHash);
      sessions.set(result.keyHash, session);
      const outcome = await checkReceipt(worker, {
        id: crypto.randomUUID(), policyHash, session, result,
        ...(action === "live" ? { mode: "live", limits: { observedAfterMs: input.observedAfterMs } } : { mode: "history" }),
      });
      if (!outcome.ok) throw new Error(outcome.error);
      rows.push({ observedAtMs: result.observedAtMs, ...outcome.values });
    }
    return rows;
  } finally {
    worker.terminate();
  }
}
