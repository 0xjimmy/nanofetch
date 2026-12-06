import { describe, expect, it, vi } from "vitest";

import { createWakingProverClient, ProofRejected, VerifierUnavailable, HttpProverClient, ZK_EVIDENCE, httpProofs } from "../src/prover/index.ts";
import type { ProverClient } from "../src/prover/index.ts";
import type { FleetControl, InstanceState } from "../src/fleet/control.ts";
import { zkFixture } from "./proof-fixture.ts";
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
      supportedEvidenceKinds: [ZK_EVIDENCE], raw: health,
    });
    expect(fetch).toHaveBeenCalledOnce();
    const [url, options] = fetch.mock.calls[0] ?? [];
    expect(url).toBe("https://prover.example/rpc/health");
    expect(options?.method).toBe("GET");
    expect(new Headers(options?.headers).get("Authorization")).toBe("Bearer secret");
  });

  it("returns the complete ZK envelope from the prover", async () => {
    const extra = { ...zkFixture, backendExtension: { marker: true } };
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(extra));
    const prover = new HttpProverClient({ baseUrl: "https://prover.example", fetch });
    const req = { feed: "binance-spot-btcusdt-last", evidenceKind: ZK_EVIDENCE };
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
    expect(await prover.observe({ evidenceKind: ZK_EVIDENCE })).toEqual({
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

  it("rejects oversized proof responses", async () => {
    const oversized = JSON.stringify({ ...zkFixture, oversized: "x".repeat(4096) });
    const boundedFetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(oversized));
    const boundedProver = new HttpProverClient({ baseUrl: "https://prover.example", fetch: boundedFetch, maxResponseBytes: 512 });
    expect(await boundedProver.observe({})).toMatchObject({
      ok: false, httpStatus: 502, failure: { stage: "prover", code: "prover_response_too_large" },
    });

  });

  it("distinguishes verifier outages from rejected proofs and reports verifier health", async () => {
    const proofs = httpProofs({
      url: "https://verifier.example/bb/",
      token: "secret-token",
    });
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ ok: true, busy: 0, capacity: 4 }))
      .mockResolvedValueOnce(new Response("disk full", { status: 503 }))
      .mockResolvedValueOnce(new Response("bad proof", { status: 422 }))
      .mockResolvedValueOnce(new Response("busy", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      expect(await proofs.health()).toEqual({ ok: true });
      expect(fetchMock.mock.calls[0]?.[0]?.toString()).toBe("https://verifier.example/bb/health");
      expect(await proofs.health()).toMatchObject({ ok: false });

      const req = {
        evidence: zkFixture,
        policy: { version: 1, name: "t", feedId: "0".repeat(64), request: { method: "GET" as const, url: "https://example.com" }, output: [], time: { mode: "fetch" as const } },
        caHash: "0".repeat(64),
        challenge: "1".repeat(64),
      };
      await expect(proofs.verify(req)).rejects.toBeInstanceOf(ProofRejected);
      await expect(proofs.verify(req)).rejects.toBeInstanceOf(VerifierUnavailable);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("streams NDJSON fetched stage events before the final proof arrives and handles stream errors", async () => {
    let releaseProof!: () => void;
    const gate = new Promise<void>((resolve) => { releaseProof = resolve; });
    const encoder = new TextEncoder();

    const fetchMock = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(async (_url, init) => {
        expect(new Headers(init?.headers).get("Accept")).toBe("application/x-ndjson, application/json");
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(encoder.encode(`${JSON.stringify({ event: "fetched", enclaveMs: 0 })}\n`));
            await gate;
            controller.enqueue(encoder.encode(`${JSON.stringify({ event: "result", enclaveMs: 0, proofMs: 0, envelope: zkFixture })}\n`));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "application/x-ndjson" } });
      })
      .mockImplementationOnce(async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(`${JSON.stringify({ event: "fetched", enclaveMs: 0 })}\n`));
            controller.enqueue(encoder.encode(`${JSON.stringify({ event: "error", httpStatus: 504, failure: { stage: "proof", code: "prove_timeout", message: "Timed out" } })}\n`));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "application/x-ndjson" } });
      });

    const prover = new HttpProverClient({ baseUrl: "https://prover.example", fetch: fetchMock });
    let sawFetched!: () => void;
    const fetchedPromise = new Promise<void>((resolve) => { sawFetched = resolve; });
    const onStage = vi.fn(() => { sawFetched(); });

    const pending = prover.observe({ feed: "hyperliquid-perp-btc-mark" }, { onStage });
    await fetchedPromise;
    expect(onStage).toHaveBeenCalledWith({ name: "fetched", enclaveMs: 0 });
    releaseProof();
    const ok = await pending;
    expect(ok).toMatchObject({ ok: true, envelope: zkFixture, stages: { enclaveMs: 0, proofMs: 0 } });

    const errRes = await prover.observe({ feed: "hyperliquid-perp-btc-mark" }, { onStage: vi.fn() });
    expect(errRes).toMatchObject({ ok: false, httpStatus: 504, failure: { stage: "proof", code: "prove_timeout" } });
  });

  it("wakes a stopped AWS Nitro host via FleetControl and coalesces concurrent wakes", async () => {
    let state: InstanceState = "stopped";
    let startCalls = 0;
    let healthChecksAfterRunning = 0;

    const fleet: FleetControl = {
      status: vi.fn(async () => state),
      start: vi.fn(async () => {
        startCalls += 1;
        state = "pending";
        return state;
      }),
      stop: vi.fn(async () => {
        state = "stopped";
        return state;
      }),
    };

    const sleep = vi.fn(async () => {
      if (state === "pending") state = "running";
    });

    const baseProver: ProverClient = {
      configured: true,
      health: vi.fn(async () => {
        if (state !== "running") return { ok: false, supportedEvidenceKinds: [] };
        healthChecksAfterRunning += 1;
        if (healthChecksAfterRunning < 2) return { ok: false, supportedEvidenceKinds: [] };
        return { ok: true, zkEnabled: true, supportedEvidenceKinds: [ZK_EVIDENCE] };
      }),
      observe: vi.fn(async () => ({
        ok: true as const,
        envelope: zkFixture,
        durationMs: 12,
      })),
    };

    const wakingProver = createWakingProverClient({
      prover: baseProver,
      fleet,
      pollIntervalMs: 1,
      wakeTimeoutMs: 5_000,
      sleep,
      onWakeLog: vi.fn(),
    });

    const coldHealth = await wakingProver.health();
    expect(coldHealth.ok).toBe(false);
    expect(coldHealth.raw?.["fleetState"]).toBe("stopped");

    const [a, b] = await Promise.all([
      wakingProver.observe({ feed: "hyperliquid-perp-btc-mark" }),
      wakingProver.observe({ feed: "hyperliquid-perp-btc-mark" }),
    ]);

    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(startCalls).toBe(1);
    expect(baseProver.observe).toHaveBeenCalledTimes(2);
  });
});
