import { previewSources } from "../../catalog";
import { checkTokens, PayloadTooLarge, readBoundedBytes } from "./validation";

const lifetime = 86_400;
type Snapshot = { data: unknown; fetchedAtMs: number };
type Fetch = (url: string, init: RequestInit) => Promise<Response>;

function reply(body: Snapshot | { error: string }, status = 200) {
  return Response.json(body, { status, headers: {
    "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
  } });
}

async function readRequest(request: Request) {
  const bytes = await readBoundedBytes(request, 8192);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const value: unknown = JSON.parse(text);
  checkTokens(text);
  if (!value || typeof value !== "object" || !("method" in value) || !("url" in value) ||
      Object.keys(value).some(key => !["method", "url", "body"].includes(key))) return;
  const body = "body" in value ? value.body : undefined;
  // Only immutable, public catalog requests. Never forward user input to fetch.
  return previewSources.find(({ policy: { transport } }) =>
    transport.method === value.method && transport.body === body && transport.url === value.url);
}

function sanitize(key: string, value: unknown) {
  if (/^(?:__proto__|constructor|prototype|authorization|cookie|set-cookie|password|secret|token|access_token|api[_-]?key)$/i.test(key)) return;
  if (typeof value === "number" && !Number.isFinite(value)) throw new Error("Invalid number");
  return value;
}

export function createPreviewHandler(send: Fetch = fetch, now = Date.now) {
  // Bounded by the number of catalog entries. Only completed values cross requests.
  const local = new Map<string, Snapshot>();
  const retryAt = new Map<string, number>();
  return async (request: Request, cache?: Cache) => {
    if (request.method !== "POST") return reply({ error: "Use POST." }, 405);
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    if (origin && origin !== url.origin) return reply({ error: "Use the same origin." }, 403);
    if (url.search || request.headers.get("Content-Type")?.split(";")[0]?.trim() !== "application/json") {
      return reply({ error: "Send a JSON request without query parameters." }, 400);
    }
    let entry;
    try {
      entry = await readRequest(request);
    } catch (e) {
      return reply({ error: "Invalid preview request." }, e instanceof PayloadTooLarge ? 413 : 400);
    }
    if (!entry) return reply({ error: "Paste a response for this request." }, 400);
    const { transport } = entry.policy;
    const key = JSON.stringify([transport.method, transport.url, transport.body]);
    const previous = local.get(key);
    if (previous && now() - previous.fetchedAtMs < lifetime * 1000) return reply(previous);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
    const cacheKey = new URL("/__preview/v1/" + Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join(""), url).href;
    const hit = await cache?.match(cacheKey).catch(() => undefined);
    if (hit) {
      const saved: Snapshot = await hit.json();
      if (now() - saved.fetchedAtMs < lifetime * 1000) {
        local.set(key, saved);
        return reply(saved);
      }
    }
    if ((retryAt.get(key) ?? 0) > now()) return reply({ error: "Try again in a few seconds." }, 429);
    retryAt.set(key, now() + transport.timeoutMs);
    try {
      const response = await send(transport.url, {
        method: transport.method, redirect: "manual", credentials: "omit",
        ...(transport.body && { body: transport.body }),
        headers: { Accept: "application/json", "User-Agent": "NanoFetch",
          ...(transport.body && { "Content-Type": "application/json" }) },
        signal: AbortSignal.timeout(transport.timeoutMs),
      });
      if (!response.ok || response.redirected) {
        await response.body?.cancel();
        return reply({ error: "The source is unavailable." }, 502);
      }
      const bytes = await readBoundedBytes(response, transport.maxBodyBytes);
      const data: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes), sanitize);
      if (data === null || typeof data !== "object") throw new Error("Expected a JSON response.");
      const snapshot = { data, fetchedAtMs: now() };
      const result = reply(snapshot);
      local.set(key, snapshot);
      if (cache) await cache.put(cacheKey, Response.json(snapshot, {
        headers: { "Cache-Control": "public, max-age=" + lifetime },
      })).catch(() => {});
      return result;
    } catch {
      return reply({ error: "Could not read a bounded JSON response from this source." }, 502);
    }
  };
}

export const preview = createPreviewHandler();
