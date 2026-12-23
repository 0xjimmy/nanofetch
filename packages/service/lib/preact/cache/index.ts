import type { Context, MiddlewareHandler } from "hono";
import { cacheBypassReason, validateSelector, shareable, validate, type CachePolicy, type Selector } from "./http";
import { memoryStore, type CacheStore, type CacheEntry } from "./store";
export { applyCache, cacheBypassReason, workersCache, type CachePolicy, type Selector } from "./http";
export { memoryStore, type CacheStore, type Snapshot, type CacheEntry } from "./store";

const requests = new WeakMap<Context, Map<string, Promise<unknown>>>();

export function memo<T>(c: Context, key: string, load: () => Promise<T>): Promise<T> {
  const reads = requests.get(c) ?? new Map<string, Promise<unknown>>();
  requests.set(c, reads);
  if (!reads.has(key)) reads.set(key, Promise.resolve().then(load));
  return reads.get(key) as Promise<T>;
}

interface Options {
  version: string;
  store?: CacheStore;
  limit?: number;
  now?: () => number;
  waitUntil?: (work: Promise<unknown>) => void;
}

type Json = string | number | boolean | null | readonly Json[] | { readonly [name: string]: Json };
type Generate = () => Promise<string | undefined>;
type Fetch = (request: Request) => Response | Promise<Response>;

function checkKey(key: string) {
  if (!key.trim() || key.length > 8192 || /\p{Cc}/u.test(key)) throw new TypeError("Invalid cache key");
}

export function createCache({ version, store = memoryStore(), limit = 128, now = Date.now, waitUntil }: Options) {
  checkKey(version);
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("Invalid cache limit");
  const pending = new Map<string, Promise<CacheEntry | undefined>>();
  const refreshing = new WeakSet<Request>();

  function change(selector: Selector, purge: boolean) {
    validateSelector(selector);
    return store.update((state) => {
      // Fence old reads and writes in the same transaction as the change.
      state.generation++;
      state.entries = state.entries.filter((entry) => {
        if (entry.version !== version || !("path" in selector ? entry.path === selector.path : entry.tags.some((tag) => selector.tags.includes(tag)))) return true;
        if (purge) return false;
        entry.invalidated ??= now();
        return true;
      });
    });
  }

  async function read(identity: string[], policy: CachePolicy, load: Generate, refresh?: Generate, path?: string) {
    const key = JSON.stringify([version, identity, policy]);
    checkKey(key);
    const { entries, generation } = await store.read();
    const hit = entries.find((entry) => entry.key === key);
    const expires = hit ? Math.min(hit.created + 1000 * policy.revalidate, hit.invalidated ?? Infinity) : 0;
    if (hit && now() < expires) return hit;
    const background = hit && refresh && now() < expires + 1000 * (policy.stale ?? 0);
    const id = JSON.stringify([generation, key]);

    async function generate(run: Generate) {
      const value = await run();
      if (value === undefined) return;
      const entry: CacheEntry = { key, value, version, tags: policy.tags ?? [], created: now(), ...(path ? { path } : {}) };
      await store.update((state) => {
        if (generation !== state.generation) return;
        state.entries = state.entries.filter((row) => row.key !== key);
        state.entries.push(entry);
        if (state.entries.length > limit) state.entries.splice(0, state.entries.length - limit);
      });
      return entry;
    }

    let job = pending.get(id);
    if (!job) {
      if (pending.size >= limit) return;
      job = generate(background ? refresh : load).finally(() => pending.delete(id));
      pending.set(id, job);
    }
    if (background) {
      const work = job.catch(() => undefined);
      waitUntil?.(work);
      return hit;
    }
    try {
      return await job;
    } catch (error) {
      if (hit && now() < expires + 1000 * (policy.staleIfError ?? 0)) return hit;
      throw error;
    }
  }

  async function data<T extends Json>(key: string, policy: CachePolicy, load: () => Promise<T>): Promise<T> {
    checkKey(key);
    validate(policy);
    const run = async () => JSON.stringify(await load());
    const entry = await read(["data", key], policy, run, run);
    return entry ? JSON.parse(entry.value) : load();
  }

  function response(policy: CachePolicy, fetch?: Fetch): MiddlewareHandler {
    const vary = validate(policy);
    return async (c, next) => {
      const request = c.req.raw;
      if (refreshing.has(request) || cacheBypassReason(request) || !shareable(c.res.headers, vary)) return next();
      const url = new URL(request.url);
      const identity = ["response", url.origin, url.pathname, url.search, JSON.stringify(vary.map((name) => request.headers.get(name)))];
      if (JSON.stringify([version, identity, policy]).length > 8192) return next();

      async function capture(result: Response) {
        if (result.status >= 500) throw new Error("Page regeneration failed");
        if (result.status !== 200 || !shareable(result.headers, vary) || !/\bpublic\b/i.test(result.headers.get("cache-control") ?? "")) return;
        const bytes = new Uint8Array(await result.clone().arrayBuffer());
        if (request.signal.aborted) return;
        let body = "";
        for (let offset = 0; offset < bytes.length; offset += 8192) body += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
        return JSON.stringify({ headers: Array.from(result.headers), body });
      }
      let ran = false;
      async function load() {
        ran = true;
        await next();
        return capture(c.res);
      }
      const refresh = fetch
        ? async () => {
            const copy = new Request(request.url, { headers: request.headers });
            refreshing.add(copy);
            return capture(await fetch(copy));
          }
        : undefined;
      let entry;
      try {
        entry = await read(identity, policy, load, refresh, url.pathname);
      } catch (error) {
        if (ran) return;
        if (c.finalized) throw error;
        return next();
      }
      if (!entry) {
        if (!ran) await next();
        return;
      }
      if (ran && c.res.status === 200) return;
      const { body, headers } = JSON.parse(entry.value) as { body: string; headers: [string, string][] };
      if (ran) for (const name of Array.from(c.res.headers.keys())) c.res.headers.delete(name);
      c.res = new Response(
        Uint8Array.from(body, (ch) => ch.charCodeAt(0)),
        { headers },
      );
      c.header("Age", String(Math.max(0, Math.floor((now() - entry.created) / 1000))));
      if (entry.invalidated !== undefined) {
        c.header("Cache-Control", "no-store");
        c.header("CDN-Cache-Control", undefined);
      }
    };
  }
  return { data, response, invalidate: (selector: Selector) => change(selector, false), purge: (selector: Selector) => change(selector, true) };
}
