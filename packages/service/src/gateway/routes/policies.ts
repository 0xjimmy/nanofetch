import type { Hono } from "hono";

import { getPolicyCatalog } from "../../protocol/index.ts";
import { BUNDLED_MEASUREMENTS } from "../../protocol/catalog.generated.ts";
import type { GatewayDependencies } from "../app.ts";

export function registerPoliciesRoute(app: Hono, deps: GatewayDependencies): void {
  app.get("/v1/policies", async (c) => {
    const feeds = await getPolicyCatalog();
    return c.json({
      feeds,
      measurements: BUNDLED_MEASUREMENTS.Measurements,
      pricing: deps.pricing,
      count: feeds.length,
    });
  });
}
