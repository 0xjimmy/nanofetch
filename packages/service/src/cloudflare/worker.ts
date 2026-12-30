import type { ExecutionContext, ScheduledController } from "worker-types";
import web from "../../dist/server/index.js";
import { createApiApp } from "../routes/api/index.ts";
import { refreshTrackedFeeds } from "./collector.ts";
import type { WorkerEnv } from "./config.ts";

export { PoolCoordinator } from "./collector.ts";

const apiApp = createApiApp();

export default {
  fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext) {
    const gateway = async (req: Request) => apiApp.fetch(req, env, ctx);
    if (new URL(request.url).pathname.startsWith("/api/")) return gateway(request);
    return web.fetch(request, { gateway, remote: false });
  },
  scheduled(_event: ScheduledController, env: WorkerEnv, ctx: ExecutionContext) {
    ctx.waitUntil(refreshTrackedFeeds(env));
  },
};
