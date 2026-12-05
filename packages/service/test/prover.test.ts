import { describe, expect, it, vi } from "vitest";

import { HttpProverClient, NoopProverCache } from "../src/prover/index.ts";
import type { ProverCacheAdapter } from "../src/prover/index.ts";
import { MemoryStore } from "../src/store/index.ts";
import type { ProverObserveEnvelope } from "../src/types.ts";

const raw: ProverObserveEnvelope = {
  evidenceKind: "raw-nitro-v2", canonicalPayload: "AQ==", attestationDoc: "Ag==",
};

describe("HttpProverClient", () => {
  it("reads health and deduplicates the prover's evidence capabilities", async () => {
    const health = {
      ok: true, version: 2, activeJobs: 4, zkEnabled: true, profileId: "custom", extra: "opaque",
      supportedEvidenceKinds: ["raw-nitro-v2", "proof-v3", "zk", 42, ""],
    };
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(health));
    const prover = new HttpProverClient({ baseUrl: "https://prover.example/rpc/", token: "secret", fetch });
    expect(await prover.health()).toEqual({
      ok: true, version: 2, activeJobs: 4, zkEnabled: true, profileId: "custom",
      supportedEvidenceKinds: ["raw-nitro-v2", "zk", "proof-v3"], raw: health,
    });
    expect(fetch).toHaveBeenCalledOnce();
    const [url, options] = fetch.mock.calls[0] ?? [];
    expect(url).toBe("https://prover.example/rpc/health");
    expect(options?.method).toBe("GET");
    expect(new Headers(options?.headers).get("Authorization")).toBe("Bearer secret");
  });

  it("returns the raw envelope as supplied by the prover", async () => {
    const extra = { ...raw, backendExtension: { marker: true } };
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(extra));
    const prover = new HttpProverClient({ baseUrl: "https://prover.example", fetch });
    const req = { feed: "binance-spot-btcusdt-last", evidenceKind: "raw-nitro-v2" };
    expect(await prover.observe(req)).toEqual({ ok: true, envelope: extra, durationMs: expect.any(Number) });
    const [url, options] = fetch.mock.calls[0] ?? [];
    expect(url).toBe("https://prover.example/observe");
    expect(options?.method).toBe("POST");
    expect(options?.body).toBe(JSON.stringify(req));
    expect(new Headers(options?.headers).get("Content-Type")).toBe("application/json");
    expect(new Headers(options?.headers).has("Authorization")).toBe(false);
  });

  it.each([
    { status: 501, failure: { stage: "proof", code: "unsupported_evidence", message: "Unavailable" } },
    { status: 429, failure: { stage: "input", code: "rate_limited", message: "Too many jobs", upstreamStatus: 429 } },
    { status: 503, failure: { stage: "enclave", code: "enclave_unreachable", message: "Not ready" } },
  ])("preserves a structured HTTP $status rejection", async ({ status, failure }) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(failure, { status }));
    const prover = new HttpProverClient({ baseUrl: "https://prover.example", fetch });
    expect(await prover.observe({ evidenceKind: "zk" })).toEqual({
      ok: false, httpStatus: status, failure, durationMs: expect.any(Number),
    });
  });

  it("reports a timeout when the body has not finished", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, options) =>
      new Response(new ReadableStream({
        start(controller) {
          options?.signal?.addEventListener("abort", () => controller.error(options.signal?.reason), { once: true });
        },
      })),
    );
    const prover = new HttpProverClient({ baseUrl: "https://prover.example", fetch, timeoutMs: 10 });
    expect(await prover.observe({})).toMatchObject({ ok: false, httpStatus: 504, failure: { code: "prover_timeout" } });
  });

  it("handles missing configuration and malformed HTTP responses", async () => {
    const absent = new HttpProverClient({});
    expect(await absent.health()).toEqual({ ok: false, supportedEvidenceKinds: [] });
    expect(await absent.observe({})).toMatchObject({ ok: false, httpStatus: 503 });
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response("Bad Gateway", { status: 502 }))
      .mockResolvedValueOnce(Response.json({ evidenceKind: 42 }));
    const prover = new HttpProverClient({ baseUrl: "https://prover.example", fetch });
    expect(await prover.observe({})).toMatchObject({ ok: false, httpStatus: 502, failure: { code: "prover_http_error" } });
    expect(await prover.observe({})).toMatchObject({ ok: false, httpStatus: 502, failure: { code: "invalid_prover_response" } });
  });

  it("rejects oversized responses and supports custom ProverCacheAdapter hooks", async () => {
    const oversized = JSON.stringify({ ...raw, pqProof: "x".repeat(4096) });
    const boundedFetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(oversized));
    const boundedProver = new HttpProverClient({ baseUrl: "https://prover.example", fetch: boundedFetch, maxResponseBytes: 512 });
    expect(await boundedProver.observe({})).toMatchObject({
      ok: false, httpStatus: 502, failure: { stage: "prover", code: "prover_response_too_large" },
    });

    const store = new MemoryStore();
    const entry = { profileId: "custom", cacheKey: "hit", validUntilMs: 500, r2Key: "cache/hit", meta: {} };
    await store.upsertCacheEntry(entry, "existing");
    const adapter: ProverCacheAdapter = {
      name: "example",
      async enrichObserveRequest(req, health, cache) {
        const keys = await cache.listCacheEntries(health.profileId, 100);
        return { ...req, cacheHints: keys.map((key) => key.cacheKey) };
      },
      async ingestObserveResponse(envelope, cache) {
        if (typeof envelope.newProof !== "string") throw new TypeError("Expected a new proof");
        await cache.upsertCacheEntry({ ...entry, cacheKey: "miss", r2Key: "cache/miss" }, envelope.newProof);
      },
    };
    const enriched = await adapter.enrichObserveRequest({ feed: "example-price" }, { ok: true, profileId: "custom", supportedEvidenceKinds: [] }, store);
    expect(enriched).toEqual({ feed: "example-price", cacheHints: ["hit"] });
    await adapter.ingestObserveResponse({ ...raw, newProof: "reusable" }, store);
    expect(await store.getCacheBlob("cache/miss")).toEqual(new TextEncoder().encode("reusable"));
    const noop = new NoopProverCache();
    expect(noop.name).toBe("noop");
    expect(await noop.enrichObserveRequest(enriched, { ok: true, supportedEvidenceKinds: [] }, store)).toBe(enriched);
    await expect(noop.ingestObserveResponse(raw, store)).resolves.toBeUndefined();
  });
});
