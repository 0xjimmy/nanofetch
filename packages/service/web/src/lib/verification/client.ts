import type { BrowserVerifyRequest, BrowserVerifyResponse } from "./verify-core.ts";
import type { WorkerVerifyMessage, WorkerVerifyReply } from "./worker.ts";

export type { BrowserVerifyRequest, BrowserVerifyResponse } from "./verify-core.ts";

const VERIFY_TIMEOUT_MS = 45_000;

let worker: Worker | undefined;
let nextId = 1;
const pending = new Map<number, {
  resolve: (value: BrowserVerifyResponse) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}>();

function resetWorker(reason: Error) {
  if (worker) {
    worker.terminate();
    worker = undefined;
  }
  for (const [id, entry] of pending) {
    clearTimeout(entry.timer);
    pending.delete(id);
    entry.reject(reason);
  }
}

function ensureWorker(): Worker {
  if (!worker) {
    worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    worker.addEventListener("message", (event: MessageEvent<WorkerVerifyReply>) => {
      const entry = pending.get(event.data.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      pending.delete(event.data.id);
      if (event.data.result) entry.resolve(event.data.result);
      else entry.reject(new Error(event.data.error ?? "Browser ZK verifier returned an empty response."));
    });
    worker.addEventListener("error", (event) => {
      resetWorker(new Error(event.message || "Browser ZK verifier worker encountered an error."));
    });
    worker.addEventListener("messageerror", () => {
      resetWorker(new Error("Browser ZK verifier worker received an unreadable message."));
    });
  }
  return worker;
}

export async function verifyObservationInBrowser(request: BrowserVerifyRequest): Promise<BrowserVerifyResponse> {
  if (typeof crypto === "undefined" || !crypto.subtle) {
    throw new Error("Browser ZK verification requires Web Crypto (use HTTPS or localhost).");
  }
  if (typeof Worker === "undefined") {
    const { verifyObservationLocally } = await import("./verify-core.ts");
    return verifyObservationLocally(request);
  }
  const active = ensureWorker();
  const id = nextId++;
  return new Promise<BrowserVerifyResponse>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      resetWorker(new Error("Browser ZK verification timed out."));
    }, VERIFY_TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    active.postMessage({ id, request } satisfies WorkerVerifyMessage);
  });
}
