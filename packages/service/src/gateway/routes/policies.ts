import type { Hono } from "hono";

import { getEffectivePolicyCatalog } from "../../protocol/index.ts";
import { ZK_EVIDENCE } from "../../prover/zk.ts";
import { getDepsRuntime } from "../app.ts";
import type { GatewayDependencies } from "../app.ts";
import { activeMeasurements } from "./health.ts";

export function registerPoliciesRoute(app: Hono, deps: GatewayDependencies): void {
  app.get("/v1/policies", async (c) => {
    const [feeds, { settings }] = await Promise.all([
      getEffectivePolicyCatalog(deps.store),
      getDepsRuntime(deps),
    ]);
    return c.json({
      feeds,
      measurements: activeMeasurements(deps),
      pricing: {
        ...deps.pricing,
        [ZK_EVIDENCE]: settings.auth.x402.enabled ? settings.auth.x402.priceUsd : settings.auth.mpp.priceUsd,
      },
      count: feeds.length,
    });
  });
}
