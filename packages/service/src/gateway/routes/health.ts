import type { Hono } from "hono";

import { BUNDLED_MEASUREMENTS } from "../../protocol/catalog.generated.ts";
import { ZK_EVIDENCE } from "../../prover/zk.ts";
import type { ServiceHealthResponse } from "../../types.ts";
import { getDepsBrand, getDepsRuntime } from "../app.ts";
import type { GatewayDependencies } from "../app.ts";
import { buildDefaultRuntimeSettings } from "../runtime-config.ts";

export function activeMeasurements(deps: GatewayDependencies) {
  const pcrs = deps.nitroTrust?.expectedPcrs;
  if (!pcrs) return BUNDLED_MEASUREMENTS.Measurements;
  return {
    HashAlgorithm: BUNDLED_MEASUREMENTS.Measurements.HashAlgorithm,
    PCR0: pcrs[0],
    PCR1: pcrs[1],
    PCR2: pcrs[2],
  };
}

export function registerHealthRoute(app: Hono, deps: GatewayDependencies): void {
  app.get("/v1/health", async (c) => {
    const fleetState = await deps.queue?.status().catch(() => "unknown" as const);
    const [storage, prover, verifier, cache, activeRuntime] = await Promise.allSettled([
      deps.store.healthCheck(),
      fleetState === undefined || fleetState === "unknown" || fleetState === "ready" ? deps.prover.health() : null,
      deps.proofs.health(),
      deps.store.listCacheEntries(deps.proofs.cacheNamespace),
      getDepsRuntime(deps),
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
    const runtimeCfg = activeRuntime.status === "fulfilled"
      ? activeRuntime.value
      : { settings: deps.runtimeDefaults ?? buildDefaultRuntimeSettings({ priceZkUsd: deps.pricing[ZK_EVIDENCE] }) };
    const { settings, paymentGate } = runtimeCfg;
    const effectivePricing = {
      ...deps.pricing,
      [ZK_EVIDENCE]: settings.auth.x402.enabled ? settings.auth.x402.priceUsd : settings.auth.mpp.priceUsd,
    };
    const response: ServiceHealthResponse = {
      ok: storeHealth.d1Ready && storeHealth.r2Ready && verifierHealth.ok && (health?.ok === true || fleetState !== undefined),
      service: "nanofetch-service",
      runtime: deps.runtime,
      ...(deps.sandbox ? { sandbox: true } : {}),
      brand: getDepsBrand(deps),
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
      measurements: activeMeasurements(deps),
      pricing: effectivePricing,
      auth: {
        apiKeyEnabled: settings.auth.apiKey.enabled,
        x402Enabled: settings.auth.x402.enabled,
        x402PriceUsd: settings.auth.x402.priceUsd,
        mppEnabled: settings.auth.mpp.enabled,
        mppPriceUsd: settings.auth.mpp.priceUsd,
        paymentsConfigured: Boolean(paymentGate),
        demoKeyEnabled: settings.demoKeyEnabled,
        allowInlinePolicies: settings.allowInlinePolicies,
        paymentNetwork: settings.payments.network,
        adminAuthEnabled: Boolean(deps.adminAuthEnabled),
      },
      ...(deps.contracts ? { contracts: deps.contracts } : {}),
    };
    return c.json(response);
  });
}
