import type { Hono } from "hono";

import { BUNDLED_MEASUREMENTS } from "../../protocol/catalog.generated.ts";
import type { ServiceHealthResponse } from "../../types.ts";
import type { GatewayDependencies } from "../app.ts";

export function registerHealthRoute(app: Hono, deps: GatewayDependencies): void {
  app.get("/v1/health", async (c) => {
    const fleetState = await deps.queue?.status().catch(() => "unknown" as const);
    const [storage, prover, verifier, cache] = await Promise.allSettled([
      deps.store.healthCheck(),
      fleetState === undefined || fleetState === "unknown" || fleetState === "ready" ? deps.prover.health() : null,
      deps.proofs.health(),
      deps.store.listCacheEntries(deps.proofs.cacheNamespace),
    ]);
    const health = prover.status === "fulfilled" ? prover.value : null;
    const verifierHealth = verifier.status === "fulfilled"
      ? verifier.value
      : { ok: false, error: "The native proof verifier is unavailable." };
    const kind = deps.runtime === "node-dev" ? "memory" : "d1-r2";
    const storeHealth = storage.status === "fulfilled" ? storage.value : {
      d1Ready: false,
      r2Ready: false,
    };
    const response: ServiceHealthResponse = {
      ok: storeHealth.d1Ready && storeHealth.r2Ready && verifierHealth.ok && (health?.ok === true || fleetState !== undefined),
      service: "nanofetch-service",
      runtime: deps.runtime,
      storage: { kind, ...storeHealth },
      prover: {
        ...(fleetState === undefined ? {} : { fleetState }),
        configured: deps.prover.configured,
        reachable: health?.ok === true,
        supportedEvidenceKinds: health?.supportedEvidenceKinds ?? [],
        ...(health?.version === undefined ? {} : { version: health.version }),
        ...(health?.activeJobs === undefined ? {} : { activeJobs: health.activeJobs }),
        ...(health?.zkEnabled === undefined ? {} : { zkEnabled: health.zkEnabled }),
        ...(health?.profileId === undefined ? {} : { profileId: health.profileId }),
        ...(health?.ok || (fleetState && fleetState !== "ready" && fleetState !== "unknown")
          ? {} : { error: "The prover is unavailable." }),
      },
      verifier: {
        reachable: verifierHealth.ok,
        ...(verifierHealth.ok ? {} : { error: verifierHealth.error ?? "The native proof verifier is unavailable." }),
      },
      cacheAdapter: {
        name: "barretenberg",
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
