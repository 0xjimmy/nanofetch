declare module "*/dist/server/index.js" {
  const app: {
    fetch(
      request: Request,
      env?: import("./app").WebBindings,
    ): Response | Promise<Response>;
  };
  export default app;
}

declare module "worker-types" {
  export type { D1Database, D1PreparedStatement, DurableObjectNamespace, ExecutionContext, KVNamespace, R2Bucket, ScheduledController } from "@cloudflare/workers-types";
}
