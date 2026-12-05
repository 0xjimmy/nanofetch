import type { Hono } from "hono";

import { BUNDLED_MEASUREMENTS } from "../../protocol/catalog.generated.ts";
import type { ServiceHealthResponse } from "../../types.ts";
import type { GatewayDependencies } from "../app.ts";

export function registerHealthRoute(app: Hono, deps: GatewayDependencies): void {
  app.get("/v1/health", async (c) => {
    const [storage, prover, cache] = await Promise.allSettled([
      deps.store.healthCheck(),
      deps.prover.health(),
      deps.store.listCacheEntries(),
    ]);
    const health = prover.status === "fulfilled" ? prover.value : null;
    const kind = deps.runtime === "node-dev" ? "memory" : "d1-r2";
    const storeHealth = storage.status === "fulfilled" ? storage.value : {
      d1Ready: false,
      r2Ready: false,
    };
    const response: ServiceHealthResponse = {
      ok: storeHealth.d1Ready && storeHealth.r2Ready && health?.ok === true,
      service: "nanofetch-service",
      runtime: deps.runtime,
      storage: { kind, ...storeHealth },
      prover: {
        configured: deps.prover.configured,
        reachable: health?.ok === true,
        supportedEvidenceKinds: health?.supportedEvidenceKinds ?? [],
        ...(health?.version === undefined ? {} : { version: health.version }),
        ...(health?.activeJobs === undefined ? {} : { activeJobs: health.activeJobs }),
        ...(health?.zkEnabled === undefined ? {} : { zkEnabled: health.zkEnabled }),
        ...(health?.profileId === undefined ? {} : { profileId: health.profileId }),
        ...(health?.ok ? {} : { error: "The prover is unavailable." }),
      },
      cacheAdapter: {
        name: deps.cacheAdapter.name,
        activeEntries: cache.status === "fulfilled"
          ? cache.value.filter((entry) => entry.validUntilMs > Date.now()).length
          : 0,
      },
      measurements: BUNDLED_MEASUREMENTS.Measurements,
      pricing: deps.pricing,
      ...(deps.contracts ? { contracts: deps.contracts } : {}),
    };
    return c.json(response);
  });
}
