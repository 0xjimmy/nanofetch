import { canonicalJson, parseResponse, ResponseNumber, serializeRequest } from "@nanofetch/sdk";
import type { GatewayConfig, WorkerEnv } from "../../cloudflare/config.ts";
import { error, InvalidRequest, readBoundedBytes, readJson, record } from "./validation.ts";

const utf8 = new TextDecoder("utf-8", { fatal: true });

function serializeExact(value: unknown): string {
  if (value instanceof ResponseNumber) return value.source;
  if (Array.isArray(value)) return "[" + value.map(item => item === undefined ? "null" : serializeExact(item)).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .map(([k, v]) => JSON.stringify(k) + ":" + serializeExact(v))
      .join(",") + "}";
  }
  return JSON.stringify(value);
}

function parsePreview(input: unknown) {
  if (!record(input) || Object.keys(input).some(key => !["method", "url", "body", "headers"].includes(key))) {
    throw new InvalidRequest("Supply a preview request.");
  }
  const { method, url, body, headers = [] } = input;
  if ((method !== "GET" && method !== "POST") || typeof url !== "string" ||
      (body !== undefined && typeof body !== "string") || !Array.isArray(headers)) {
    throw new InvalidRequest("Supply a GET or POST request with a public HTTPS URL.");
  }
  const custom = headers.map((field: unknown) => {
    if (!record(field) || Object.keys(field).length !== 2 || typeof field.k !== "string" || typeof field.v !== "string" ||
        /^(?:cf-|sec-|x-real-ip$|origin$|referer$|x-http-method|x-method-override)/.test(field.k) ||
        (field.k === "user-agent" && field.v !== "NanoFetch") || (field.k === "accept" && field.v !== "application/json")) {
      throw new InvalidRequest("Use only public request headers.");
    }
    return { k: field.k, v: field.v };
  });
  // The SDK checks the exact URL, DNS labels, header order, framing fields and canonical POST body.
  try {
    serializeRequest({
      method, url, ...(body !== undefined && { body }), ...(custom.length && { headers: custom }),
      pqHybridTls: false, maxHeaderBytes: 16_384, maxBodyBytes: 1_048_576, timeoutMs: 10_000,
    });
  } catch {
    throw new InvalidRequest("Use a public HTTPS URL, sorted public headers and a canonical JSON body for POST.");
  }
  const host = new URL(url).hostname;
  if (/(?:^|\.)(?:localhost|local|internal|home\.arpa)$/.test(host)) {
    throw new InvalidRequest("Use a public DNS name.");
  }
  return { method, url, body, headers: custom };
}

const sensitive = /^(?:__proto__|constructor|prototype|authorization|cookie|set-cookie|password|secret|token|access_token|api[_-]?key)$/i;

function sanitize(data: object) {
  for (const [key, value] of Object.entries(data)) {
    if (sensitive.test(key)) Reflect.deleteProperty(data, key);
    else if (value && typeof value === "object" && !(value instanceof ResponseNumber)) sanitize(value);
  }
}

function reply(body: string, cache: "HIT" | "MISS") {
  return new Response(body, { headers: {
    "Content-Type": "application/json; charset=UTF-8",
    "X-NanoFetch-Cache": cache, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
  } });
}

export async function preview(request: Request, env: WorkerEnv, config: GatewayConfig) {
  const origin = request.headers.get("Origin");
  if (origin !== null && origin !== new URL(request.url).origin && !config.corsOrigins.includes("*") && !config.corsOrigins.includes(origin)) {
    return error(403, "ORIGIN_DENIED", "Use an allowed origin.");
  }
  if (request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new InvalidRequest("Send an application/json request.");
  }
  const { method, url, body, headers } = parsePreview(await readJson(request, 8192));
  const encoded = new TextEncoder().encode(canonicalJson([method, url, body ?? null, headers]));
  const key = "preview:v1:" + new Uint8Array(await crypto.subtle.digest("SHA-256", encoded)).toHex();
  const cached = await env.PREVIEW_CACHE.get(key, "text");
  if (cached) return reply(cached, "HIT");

  const clientKey = request.headers.get("CF-Connecting-IP") ?? "unknown";
  const limiter = env.POOL_COORDINATOR.getByName("preview:" + clientKey);
  const permit = await limiter.fetch("https://pool/preview", { method: "POST" });
  if (permit.status === 429) return error(429, "RATE_LIMITED", "Too many previews. Try again in a minute.");
  if (!permit.ok) return error(503, "UNAVAILABLE", "Preview is unavailable.");

  const outgoing = new Headers({ Accept: "application/json", "User-Agent": "NanoFetch" });
  for (const { k, v } of headers) outgoing.set(k, v);
  if (method === "POST") outgoing.set("Content-Type", "application/json");
  let snapshot: string;
  try {
    const response = await fetch(url, {
      method, headers: outgoing, body: body ?? null, redirect: "manual", credentials: "omit",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok || response.redirected) {
      await response.body?.cancel();
      return error(502, "PREVIEW_FAILED", "The source is unavailable.");
    }
    const limit = Math.min(config.limits.maxBodyBytes ?? 1_048_576, 1_048_576);
    const data = parseResponse(utf8.decode(await readBoundedBytes(response, limit)), limit);
    if (!data || typeof data !== "object" || data instanceof ResponseNumber) throw new Error("Invalid JSON response.");
    sanitize(data);
    snapshot = `{"data":${serializeExact(data)},"fetchedAtMs":${Date.now()}}`;
  } catch {
    return error(502, "PREVIEW_FAILED", "Could not read a bounded JSON response from the source.");
  }
  const expirationTtl = Math.min(86_400, Math.max(60, Math.floor(config.previewCacheTtlSeconds)));
  await env.PREVIEW_CACHE.put(key, snapshot, { expirationTtl });
  return reply(snapshot, "MISS");
}
