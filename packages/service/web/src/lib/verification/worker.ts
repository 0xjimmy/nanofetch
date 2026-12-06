import { verifyObservationLocally } from "./verify-core.ts";
import type { BrowserVerifyRequest, BrowserVerifyResponse } from "./verify-core.ts";

export interface WorkerVerifyMessage {
  id: number;
  request: BrowserVerifyRequest;
}

export interface WorkerVerifyReply {
  id: number;
  result?: BrowserVerifyResponse;
  error?: string;
}

let queue: Promise<void> = Promise.resolve();

self.addEventListener("message", (event: MessageEvent<WorkerVerifyMessage>) => {
  const { id, request } = event.data;
  queue = queue.then(async () => {
    try {
      const result = await verifyObservationLocally(request);
      self.postMessage({ id, result } satisfies WorkerVerifyReply);
    } catch (error) {
      self.postMessage({
        id,
        error: error instanceof Error ? error.message : "Browser ZK verifier worker failed.",
      } satisfies WorkerVerifyReply);
    }
  });
});
