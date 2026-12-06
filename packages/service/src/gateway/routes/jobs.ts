import type { Hono } from "hono";

import { JOB_HEADER } from "../app.ts";
import type { GatewayDependencies } from "../app.ts";

export function registerJobRoute(app: Hono, deps: GatewayDependencies): void {
  app.get("/v1/jobs/:id", async (c) => {
    const id = c.req.param("id");
    const job = await deps.store.getJob(id) ?? await deps.queue?.pending(id);
    if (!job) return c.json({ code: "job_not_found", message: "The job does not exist." }, 404);
    c.header("Cache-Control", "no-store");
    c.header(JOB_HEADER, job.jobId);
    return c.json(job);
  });
}
