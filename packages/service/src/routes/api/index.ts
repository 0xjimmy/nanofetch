import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { matchedRoutes } from "hono/route";
import {
  canonicalJson, hashPolicy, parseObservation, parseSession, type Hash, type HealthResponse, type PublicFeedValue,
} from "@nanofetch/sdk";
import { createArchive, type PageRequest } from "../../cloudflare/archive.ts";
import { admission, collect, coordinator, isLive, type Collected } from "../../cloudflare/collector.ts";
import { readGatewayConfig, type GatewayConfig, type WorkerEnv } from "../../cloudflare/config.ts";
import { verifierReady, verifyCollectedObservation } from "../../cloudflare/verifier.ts";
import { purchase } from "../../cloudflare/purchases.ts";
import { preview } from "./preview.ts";
import { error, hash, integer, InvalidRequest, PayloadTooLarge, readObservation, record } from "./validation.ts";

type Api = { Bindings: WorkerEnv; Variables: { config: GatewayConfig; query: URLSearchParams } };

function archive(c: Context<Api>) {
  return createArchive(c.env.SERVICE_DB, c.env.EVIDENCE_BUCKET, c.var.config);
}

function payment(c: Context<Api>) {
  const { SERVICE_DB: db, MPP_SECRET_KEY: mppSecretKey } = c.env;
  const tokenFor = (name: string) => {
    const value: unknown = Reflect.get(c.env, name);
    return typeof value === "string" ? value : undefined;
  };
  return { db, config: c.var.config, request: c.req.raw, tokenFor, ...(mppSecretKey && { mppSecretKey }) };
}

const missing = () => error(404, "POLICY_NOT_FOUND", "Unknown policy hash.");

function wrongMethod(method: string) {
  const response = error(405, "METHOD_NOT_ALLOWED", `Use ${method}.`);
  response.headers.set("Allow", method);
  return response;
}

function publicValue({ payload, observedAtMs }: PublicFeedValue): PublicFeedValue {
  return { payload, observedAtMs };
}

function historyQuery(query: URLSearchParams, feedHash?: Hash): PageRequest {
  const from = integer(query.get("from"));
  const to = integer(query.get("to"));
  const limit = query.has("limit") ? integer(query.get("limit")) : 100;
  if (from >= to || limit > 100) throw new InvalidRequest("Use from < to and a limit of 1 to 100.");
  const cursor = query.get("cursor");
  if (cursor !== null && !/^[0-9a-f]{64}$/.test(cursor)) throw new InvalidRequest("Invalid history cursor.");
  return {
    route: feedHash ? "public" : "paid", policyHash: feedHash ?? hash(query.get("policyHash")),
    from, to, limit, cursor,
  };
}

async function health(env: WorkerEnv, config: GatewayConfig): Promise<HealthResponse["collector"]> {
  if (!config.collectorUrl) return "unconfigured";
  try {
    const response = await coordinator(env, config).fetch("https://pool/health");
    const status = await response.json<{ collector: string }>();
    return response.ok && status.collector === "ready" ? "ready" : "unavailable";
  } catch {
    return "unavailable";
  }
}

function applyHeaders(path: string, response: Response) {
  if (path === "/api/access") response.headers.set("Cache-Control", "no-store");
  if (path === "/api/observe" || path === "/api/history" || path === "/api/preview") {
    response.headers.set("Cache-Control", "private, no-store");
  }
  if (path === "/api/preview") response.headers.set("X-Content-Type-Options", "nosniff");
  return response;
}

export function createApiApp() {
  const app = new Hono<Api>();
  app.onError((cause, c) => {
    const response = cause instanceof PayloadTooLarge ? error(413, "PAYLOAD_TOO_LARGE", cause.message)
      : cause instanceof InvalidRequest ? error(400, "INVALID_REQUEST", cause.message)
      : error(503, "UNAVAILABLE", "The gateway is unavailable.");
    return applyHeaders(c.req.path, response);
  });

  app.use("/api/*", async (c, next) => {
    c.set("config", readGatewayConfig(c.env.NANOFETCH_GATEWAY_CONFIG, c.env.NANOFETCH_POOL_CONFIG));
    await next();
    applyHeaders(c.req.path, c.res);
  });
  app.use("/api/*", cors({
    origin: (origin, c) => {
      const allowed = c.var.config.corsOrigins;
      return allowed.includes("*") ? "*" : allowed.includes(origin) ? origin : null;
    },
    allowMethods: ["GET", "POST", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization", "X-API-Key", "Payment-Signature", "Idempotency-Key"],
    exposeHeaders: ["Payment-Required", "Payment-Response", "WWW-Authenticate", "Payment-Receipt", "X-NanoFetch-Access", "X-NanoFetch-Cache"],
  }));
  app.use("/api/*", async (c, next) => {
    const route = matchedRoutes(c).find(route => route.method !== "ALL");
    if (!route) return next();
    // Hono sends HEAD to the GET handler. Never start a purchase for HEAD.
    if (c.req.method !== route.method) return wrongMethod(route.method);
    const query = new URL(c.req.url).searchParams;
    const allowed = route.path.endsWith("/series") ? ["from", "to", "bucket"]
      : route.path.endsWith("/history") ? ["from", "to", "limit", "cursor"] : [];
    if (route.path === "/api/history") allowed.push("policyHash");
    for (const name of query.keys()) {
      if (!allowed.includes(name) || query.getAll(name).length !== 1) {
        throw new InvalidRequest("Unknown or duplicate query parameter.");
      }
    }
    c.set("query", query);
    await next();
  });

  app.get("/api/access", c => c.json(c.var.config.access));
  app.get("/api/health", async c => {
    const [store, collector] = await Promise.all([archive(c), health(c.env, c.var.config)]);
    return c.json({ ok: true, ready: collector === "ready", collector, feeds: store.feeds.length } satisfies HealthResponse);
  });
  app.get("/api/feeds", async c => c.json((await archive(c)).feeds));
  app.get("/api/feeds/summary", async c => {
    const rows = await (await archive(c)).summaries();
    return c.json(rows.map(({ feed, items }) => ({ feed, items: items.map(publicValue) })));
  });
  app.get("/api/feeds/:policyHash/latest", async c => {
    const policyHash = hash(c.req.param("policyHash"));
    const store = await archive(c);
    if (!store.feeds.some(feed => feed.policyHash === policyHash)) return missing();
    const result = await store.latest(policyHash);
    return result ? c.json(publicValue(result)) : error(404, "NO_VALUE", "No observations yet.");
  });
  app.get("/api/feeds/:policyHash/history", async c => {
    const input = historyQuery(c.var.query, hash(c.req.param("policyHash")));
    const store = await archive(c);
    if (!store.feeds.some(feed => feed.policyHash === input.policyHash)) return missing();
    const page = await store.history(input);
    if (!page) throw new InvalidRequest("Invalid history cursor.");
    return c.json({ items: page.items.map(publicValue), nextCursor: page.nextCursor });
  });
  app.get("/api/feeds/:policyHash/series", async c => {
    const policyHash = hash(c.req.param("policyHash"));
    const { query } = c.var;
    const from = integer(query.get("from"));
    const to = integer(query.get("to"));
    const bucket = integer(query.get("bucket"));
    if (from >= to || (to - from) / bucket > 180 || to - from > 30 * 86_400_000) {
      throw new InvalidRequest("Use a range of up to 30 days and 180 intervals.");
    }
    const store = await archive(c);
    const feed = store.feeds.find(feed => feed.policyHash === policyHash);
    if (!feed) return missing();
    return c.json({ items: await store.series(feed, from, to, bucket) });
  });
  app.get("/api/policies/:policyHash", async c => {
    const policy = await (await archive(c)).policy(hash(c.req.param("policyHash")));
    return policy ? c.json(policy) : missing();
  });
  app.get("/api/sessions/:keyHash", async c => {
    const session = await (await archive(c)).session(hash(c.req.param("keyHash")));
    return session ? c.json(session) : error(404, "SESSION_NOT_FOUND", "Unknown session key.");
  });
  app.post("/api/preview", c => preview(c.req.raw, c.env, c.var.config));

  app.get("/api/history", async c => {
    const input = historyQuery(c.var.query);
    const store = await archive(c);
    if (!await store.policy(input.policyHash)) return missing();
    return purchase({
      ...payment(c), product: "historyPage", terms: canonicalJson(input),
      async run() {
        const page = await store.history(input);
        return page ? Response.json(page) : error(400, "INVALID_REQUEST", "Invalid history cursor.");
      },
    });
  });
  app.post("/api/observe", async c => {
    const { config } = c.var;
    const deadlineMs = Date.now() + config.deadlineSeconds * 1000;
    const input = await readObservation(c.req.raw);
    if (input.policy && !config.allowInlinePolicies) return error(403, "INLINE_DISABLED", "Supply a policy hash.");
    const store = await archive(c);
    const policyHash = input.policyHash ?? await hashPolicy(input.policy);
    const policy = input.policy ?? await store.policy(policyHash);
    if (!policy) return missing();
    const work = { policy, policyHash };
    const denied = admission(config, work);
    if (denied) return denied;
    const cutoff = input.observedAfterMs;
    let candidate: Collected | undefined;
    const eligible = () => !!candidate && Date.now() < deadlineMs && isLive(config, candidate, cutoff) &&
      (!config.pool || verifierReady(c.env, config.pool.manifestDigest, candidate.result.keyHash));
    const response = await purchase({
      ...payment(c), product: "observation", eligible, terms: canonicalJson(["observe", policyHash, cutoff]),
      async run() {
        const latest = await store.latest(policyHash);
        if (latest && latest.observedAtMs > cutoff) {
          const session = await store.session(latest.keyHash);
          if (session && config.pool && verifierReady(c.env, config.pool.manifestDigest) &&
              (await verifyCollectedObservation({ env: c.env, ...work, result: latest, session })).ok &&
              Date.now() < deadlineMs && isLive(config, { result: latest, session }, cutoff)) {
            candidate = { result: latest, session };
            return Response.json({ result: latest });
          }
        }
        const item = await collect(c.env, config, work, cutoff, deadlineMs);
        if (item instanceof Response) return item;
        candidate = item;
        return Response.json(item);
      },
      async stage(body, claim) {
        const item: unknown = JSON.parse(body);
        if (!record(item)) throw new Error("Invalid purchase outcome.");
        if (!("session" in item)) return [];
        return store.stage(policyHash, policy, parseObservation(item.result), parseSession(item.session), claim);
      },
    });
    if (!response.ok) return response;
    const outcome: unknown = await response.json();
    if (!record(outcome)) throw new Error("Invalid purchase outcome.");
    return Response.json(parseObservation(outcome.result), { headers: response.headers });
  });

  // Register fallbacks after the real handlers so unknown paths still reach notFound.
  for (const { method, path } of app.routes.slice()) {
    if (method !== "ALL") app.all(path, () => wrongMethod(method));
  }
  app.notFound(() => error(404, "NOT_FOUND", "Unknown API route."));
  return app;
}
