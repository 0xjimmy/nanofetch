import type { D1Database, DurableObjectNamespace, ExecutionContext, R2Bucket, ScheduledController } from "worker-types";
import web from "../../dist/server/index.js";
import { handleApiRequest } from "../routes/api/index.ts";
import { createMemoryGatewayStore, poolStatus, type GatewayStore } from "./store.ts";

export class PoolCoordinator {
  async fetch(request: Request) {
    if (new URL(request.url).pathname !== "/status") {
      return Response.json({ error: { code: "NOT_FOUND", message: "Unknown pool route." } }, { status: 404 });
    }
    return Response.json(poolStatus);
  }
}

interface Env {
  SERVICE_DB: D1Database;
  EVIDENCE_BUCKET: R2Bucket;
  POOL_COORDINATOR: DurableObjectNamespace;
  NANOFETCH_MODE: string;
  NANOFETCH_ACCESS?: unknown;
}

let store: Promise<GatewayStore> | undefined;
function localStore() {
  return store ??= createMemoryGatewayStore();
}

export async function scheduled(_event: ScheduledController, env: Env, _ctx: ExecutionContext) {
  if (env.NANOFETCH_MODE === "mock-local") (await localStore()).tick();
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext) {
    const { pathname } = new URL(request.url);
    const store = env.NANOFETCH_MODE === "mock-local" ? localStore() : undefined;
    if (pathname.startsWith("/api/")) return handleApiRequest(request, store, env.NANOFETCH_ACCESS);
    return web.fetch(request, store
      ? { gateway: req => handleApiRequest(req, store, env.NANOFETCH_ACCESS), remote: false }
      : { unavailable: true, mode: env.NANOFETCH_MODE || "unconfigured" });
  },
  scheduled,
};
