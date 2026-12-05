import type { ServiceStore } from "../store/interface.ts";
import type { ProverHealth, ProverObserveEnvelope, ProverObserveRequest } from "../types.ts";

export interface ProverCacheAdapter {
  readonly name: string;
  enrichObserveRequest(req: ProverObserveRequest, health: ProverHealth, store: ServiceStore): Promise<ProverObserveRequest>;
  ingestObserveResponse(envelope: ProverObserveEnvelope, store: ServiceStore): Promise<void>;
}

export class NoopProverCache implements ProverCacheAdapter {
  readonly name = "noop";

  async enrichObserveRequest(req: ProverObserveRequest, _health: ProverHealth, _store: ServiceStore): Promise<ProverObserveRequest> {
    return req;
  }

  async ingestObserveResponse(_envelope: ProverObserveEnvelope, _store: ServiceStore): Promise<void> {}
}
