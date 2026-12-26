import { preview } from "./preview";
import { parseAccess, hashPolicy, type ErrorResponse, type PublicFeedValue } from "@nanofetch/sdk";
import type { GatewayStore, PageRequest } from "../../cloudflare/store.ts";
import { hash, integer, InvalidRequest, PayloadTooLarge, readObservation } from "./validation.ts";

function error(status: number, code: string, message: string) {
  return Response.json({ error: { code, message } } satisfies ErrorResponse, { status });
}

function publicValue({ payload, observedAtMs }: PublicFeedValue): PublicFeedValue {
  return { payload, observedAtMs };
}

function historyQuery(query: URLSearchParams, feedHash?: string): PageRequest {
  const from = integer(query.get("from"));
  const to = integer(query.get("to"));
  const limit = query.has("limit") ? integer(query.get("limit")) : 100;
  if (from >= to || limit > 100) throw new InvalidRequest("Use from < to and a limit of 1 to 100.");
  return {
    route: feedHash ? "public" : "paid", policyHash: feedHash ?? hash(query.get("policyHash")),
    from, to, limit, cursor: query.get("cursor"),
  };
}

async function mockPayment(request: Request) {
  const key = request.headers.get("X-API-Key");
  const x402 = request.headers.get("Payment-Signature");
  const auth = request.headers.get("Authorization");
  if ([key, x402, auth].filter(Boolean).length > 1 || (auth && !/^Payment .+/.test(auth))) {
    throw new InvalidRequest("Use one mock payment method.");
  }
  const method = x402 ? "x402" : auth ? "mpp" : key ? "api-key" : "mock-local";
  const headers = new Headers({ "X-NanoFetch-Access": method });
  if (x402) headers.set("Payment-Response", "mock-local");
  if (auth) headers.set("Payment-Receipt", "mock-local");
  if (key) headers.set("X-API-Key", "mock-local");
  // Never store or reflect credentials. A payment authorization is itself a retry key.
  const identity = JSON.stringify([method, key ?? x402 ?? auth, x402 || auth ? null :
    request.headers.get("Idempotency-Key") ?? crypto.randomUUID()]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity));
  return { headers, id: new Uint8Array(digest).join(".") };
}

async function route(request: Request, { pathname, searchParams }: URL, store: GatewayStore) {
  const match = /^\/api\/(health|feeds|feeds\/summary|observe|history|(?:sessions|policies)\/([^/]+)|feeds\/([^/]+)\/(latest|history|series))$/.exec(pathname);
  if (!match) return error(404, "NOT_FOUND", "Unknown API route.");
  const method = pathname === "/api/observe" ? "POST" : "GET";
  if (request.method !== method) {
    const response = error(405, "METHOD_NOT_ALLOWED", `Use ${method}.`);
    response.headers.set("Allow", method);
    return response;
  }

  const paidHistory = pathname === "/api/history";
  const allowed = match[4] === "series" ? ["from", "to", "bucket"] : paidHistory || match[4] === "history" ? ["from", "to", "limit", "cursor"] : [];
  if (paidHistory) allowed.push("policyHash");
  for (const name of searchParams.keys()) {
    if (!allowed.includes(name) || searchParams.getAll(name).length !== 1) {
      throw new InvalidRequest("Unknown or duplicate query parameter.");
    }
  }

  const missing = () => error(404, "POLICY_NOT_FOUND", "Unknown policy hash.");
  if (pathname === "/api/health") return Response.json(store.health);
  if (pathname === "/api/feeds") return Response.json(store.feeds);
  if (pathname === "/api/feeds/summary") {
    return Response.json(store.feeds.map(feed => ({
      feed, items: store.recent(feed.policyHash).map(publicValue),
    })));
  }
  if (pathname.startsWith("/api/policies/")) {
    const policy = store.policy(hash(match[2]));
    return policy ? Response.json(policy) : missing();
  }
  if (pathname.startsWith("/api/sessions/")) {
    const session = store.session(hash(match[2]));
    return session ? Response.json(session) : error(404, "SESSION_NOT_FOUND", "Unknown session key.");
  }
  if (match[3]) {
    const feedHash = hash(match[3]);
    const feed = store.feeds.find(feed => feed.policyHash === feedHash);
    if (!feed) return missing();
    if (match[4] === "series") {
      const from = integer(searchParams.get("from"));
      const to = integer(searchParams.get("to"));
      const bucket = integer(searchParams.get("bucket"));
      if (from >= to || (to - from) / bucket > 180 || to - from > 30 * 86_400_000) {
        throw new InvalidRequest("Use a range of up to 30 days and 180 intervals.");
      }
      return Response.json({ items: store.series(feed, from, to, bucket) });
    }
    if (match[4] === "latest") {
      const result = store.latest(feedHash);
      return result ? Response.json(publicValue(result)) : error(404, "NO_VALUE", "No observations yet.");
    }
    const page = store.history(historyQuery(searchParams, feedHash));
    if (!page) throw new InvalidRequest("Invalid history cursor.");
    return Response.json({ items: page.items.map(publicValue), nextCursor: page.nextCursor });
  }

  const { headers, id } = await mockPayment(request);
  const input = paidHistory ? historyQuery(searchParams) : await readObservation(request);
  const policyHash = input.policyHash ?? await hashPolicy(input.policy);
  const policy = "policy" in input && input.policy ? input.policy : store.policy(policyHash);
  if (!policy) return missing();
  const terms = JSON.stringify([pathname, policyHash, "observedAfterMs" in input ? input.observedAfterMs : input]);
  const previous = store.purchase(id);
  if (previous) {
    if (previous.terms !== terms) return error(409, "PAYMENT_CONFLICT", "This purchase has different terms.");
    return Response.json(previous.item, { headers });
  }

  const item = "observedAfterMs" in input
    ? store.observe(policyHash, policy, input.observedAfterMs)
    : store.history(input);
  if (!item) {
    if (paidHistory) throw new InvalidRequest("Invalid history cursor.");
    return error(504, "DEADLINE_EXCEEDED", "The mock clock cannot meet the requested cutoff.");
  }
  store.savePurchase(id, { terms, item });
  return Response.json(item, { headers });
}

function accessResponse(request: Request, url: URL, access: unknown) {
  if (request.method !== "GET") {
    const response = error(405, "METHOD_NOT_ALLOWED", "Use GET.");
    response.headers.set("Allow", "GET");
    return response;
  }
  if (url.search) return error(400, "INVALID_REQUEST", "Access takes no parameters.");
  try {
    return Response.json(parseAccess(access), { headers: { "Cache-Control": "no-store" } });
  } catch {
    return error(503, "UNAVAILABLE", "Access terms are unavailable.");
  }
}

export async function handleApiRequest(
  request: Request, store: GatewayStore | Promise<GatewayStore> | undefined, access?: unknown,
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/api/access") return accessResponse(request, url, access);
  if (url.pathname === "/api/preview") {
    const caches = globalThis.caches as (CacheStorage & { default?: Cache }) | undefined;
    return preview(request, caches?.default);
  }
  let response: Response;
  try {
    response = store
      ? await route(request, url, await store)
      : error(503, "UNAVAILABLE", "The gateway is unavailable.");
  } catch (cause) {
    if (cause instanceof PayloadTooLarge) response = error(413, "PAYLOAD_TOO_LARGE", cause.message);
    else if (cause instanceof InvalidRequest) response = error(400, "INVALID_REQUEST", cause.message);
    else throw cause;
  }
  if (url.pathname === "/api/observe" || url.pathname === "/api/history") {
    response.headers.set("Cache-Control", "private, no-store");
  }
  return response;
}
