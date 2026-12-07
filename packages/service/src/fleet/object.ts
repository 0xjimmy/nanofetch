import { DurableObject } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types";

import type { QueuedObservation } from "../gateway/observation-work.ts";
import { configured, fleetToken, gatewayDependencies } from "../worker-runtime.ts";
import type { WorkerBindings } from "../worker-runtime.ts";
import { httpFleetControl } from "./control.ts";
import { FleetQueue } from "./queue.ts";

export class NitroFleet extends DurableObject<WorkerBindings> {
  private readonly queue: FleetQueue;

  constructor(ctx: DurableObjectState, env: WorkerBindings) {
    super(ctx, env);
    const seconds = Number(configured(env.NANOFETCH_FLEET_IDLE_SECONDS) ?? "300");
    if (!Number.isSafeInteger(seconds * 1_000) || seconds < 0 || !Number.isInteger(seconds)) {
      throw new Error("Set the fleet idle timeout to zero or a positive integer in seconds.");
    }
    this.queue = new FleetQueue(ctx.storage, seconds * 1_000);
  }

  async submit(work: QueuedObservation) { return this.queue.submit(work); }
  async status() { return this.queue.status(); }
  async pending(jobId: string) { return this.queue.pending(jobId); }
  async lookup(requestKey: string, includeRecent: boolean) { return this.queue.lookup(requestKey, includeRecent); }

  async alarm() {
    const [token, deps] = await Promise.all([fleetToken(this.env), gatewayDependencies(this.env)]);
    const url = configured(this.env.NANOFETCH_FLEET_CONTROL_URL);
    if (!token || !url || !deps) throw new Error("The Nitro fleet is not configured.");
    await this.queue.advance(deps, httpFleetControl({ url, token, allowLoopback: true }));
  }
}
