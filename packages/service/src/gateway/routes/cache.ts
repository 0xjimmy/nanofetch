import type { Hono } from "hono";

import type { GatewayDependencies } from "../app.ts";

export function registerCacheRoute(app: Hono, deps: GatewayDependencies): void {
  app.get("/v1/cache", async (c) => {
    const profileId = c.req.query("profileId");
    const entries = (await deps.store.listCacheEntries()).filter((entry) =>
      entry.validUntilMs > Date.now() && (profileId === undefined || entry.profileId === profileId));
    // R2 keys and cache metadata belong to the prover, not the public endpoint.
    const active = entries.map(({ profileId, cacheKey, validUntilMs }) =>
      ({ profileId, cacheKey, validUntilMs }));
    return c.json({ adapter: deps.cacheAdapter.name, activeEntries: active.length, entries: active });
  });
}
