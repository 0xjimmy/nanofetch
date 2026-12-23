import type { D1Database, DurableObjectNamespace, ExecutionContext, R2Bucket, ScheduledController } from "@cloudflare/workers-types";
import web from "../dist/server/index.js";
import { handleGatewayRequest } from "./gateway/router.ts";
import { createMemoryGatewayStore, type GatewayStore } from "./gateway/store.ts";

export { PoolCoordinator } from "./gateway/pool-coordinator.ts";

interface Env {
  SERVICE_DB: D1Database;
  EVIDENCE_BUCKET: R2Bucket;
  POOL_COORDINATOR: DurableObjectNamespace;
  NANOFETCH_MODE: string;
}

let store: Promise<GatewayStore> | undefined;
function localStore() {
  store ??= createMemoryGatewayStore();
  return store;
}

export async function scheduled(_event: ScheduledController, env: Env, _ctx: ExecutionContext) {
  if (env.NANOFETCH_MODE === "mock-local") (await localStore()).tick();
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext) {
    const { pathname } = new URL(request.url);
    const mockEnabled = env.NANOFETCH_MODE === "mock-local";
    if (!pathname.startsWith("/v1/")) {
      return web.fetch(request, mockEnabled
        ? { gateway: req => handleGatewayRequest(req, { store: localStore() }), remote: false }
        : { unavailable: true, mode: env.NANOFETCH_MODE || "unconfigured" });
    }
    if (!mockEnabled) {
      const headers = pathname === "/v1/observe" || pathname === "/v1/history"
        ? { "Cache-Control": "private, no-store" }
        : undefined;
      return Response.json(
        { error: { code: "UNAVAILABLE", message: "Only mock-local mode is available." } },
        { status: 503, ...(headers && { headers }) },
      );
    }
    return handleGatewayRequest(request, { store: localStore() });
  },
  scheduled,
};
