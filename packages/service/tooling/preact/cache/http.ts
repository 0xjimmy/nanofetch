import type { Context } from "hono";

export interface CachePolicy {
  revalidate: number;
  stale?: number;
  staleIfError?: number;
  browser?: number;
  tags?: readonly string[];
  vary?: readonly string[];
}

export type Selector = { path: string } | { tags: readonly string[] };

function checkTags(tags: readonly string[]) {
  if (!tags.length || tags.some((tag) => !/^[a-zA-Z0-9_.:-]{1,128}$/.test(tag))) throw new TypeError("Invalid cache tags");
}

export function validateSelector(selector: Selector) {
  if ("tags" in selector) {
    checkTags(selector.tags);
    return;
  }
  const { path } = selector;
  if (!/^\/(?!\/)/.test(path) || new URL(path, "https://example.com").pathname !== path) throw new TypeError("Invalid cache path");
}

export function validate(policy: CachePolicy) {
  for (const seconds of [policy.revalidate, policy.browser ?? 0, policy.stale ?? 0, policy.staleIfError ?? 0]) {
    if (!Number.isSafeInteger(seconds) || seconds < 0 || seconds > 2147483647) throw new RangeError("Invalid cache duration");
  }
  if (policy.tags) checkTags(policy.tags);
  const vary = policy.vary?.map((name) => name.toLowerCase()) ?? [];
  if (vary.some((name) => !/^accept(-language|-encoding)?$/.test(name))) throw new TypeError("Unsupported cache variant");
  return vary;
}

// Expose the decision for diagnostics without returning any header or query values.
const cloudflareCookies = /^(?:__cf_bm|__cf_ob|__cf_mw|__cfruid|cf_clearance|_cfuvid|__cflb)$/i;

function cloudflareCookieOnly(header: string | null) {
  if (!header) return true;
  return header.split(";").every(part => {
    const name = part.trim().split("=")[0] ?? "";
    return !name || cloudflareCookies.test(name);
  });
}

export function cacheBypassReason(request: Request) {
  if (request.method !== "GET") return "method";
  if (request.signal.aborted) return "aborted";
  const { headers } = request;
  if (headers.has("authorization") || headers.has("proxy-authorization") || headers.has("x-api-key")) return "credentials";
  if (headers.has("cookie") && !cloudflareCookieOnly(headers.get("cookie"))) return "cookie";
  if (headers.has("range")) return "range";
  if (/no-cache|no-store/i.test(headers.get("cache-control") ?? "")) return "request-policy";
  const url = new URL(request.url);
  if (headers.has("x-preview") || headers.has("x-draft") || /\/(preview|draft)(\/|$)/i.test(url.pathname)) return "preview";
  if (Array.from(url.searchParams.keys()).some((key) => /preview|draft|token|password|secret|api[_-]?key/i.test(key))) return "private-query";
  return undefined;
}

export function shareable(headers: Headers, vary: string[]) {
  return (
    !["set-cookie", "content-range", "transfer-encoding"].some((name) => headers.has(name)) &&
    !/private|no-store|no-cache/i.test(["cache-control", "cdn-cache-control", "cloudflare-cdn-cache-control"].map((key) => headers.get(key)).join(",")) &&
    !/nonce-/i.test(headers.get("content-security-policy") ?? "") &&
    !headers
      .get("vary")
      ?.split(",")
      .some((name) => !vary.includes(name.trim().toLowerCase()))
  );
}

export function applyCache(c: Context, policy?: CachePolicy | false): void {
  const vary = policy ? validate(policy) : [];
  if (!policy || cacheBypassReason(c.req.raw) || !shareable(c.res.headers, vary)) {
    c.header("Cache-Control", "private, no-store");
    for (const key of ["Cache-Tag", "CDN-Cache-Control", "Cloudflare-CDN-Cache-Control"]) c.header(key, undefined);
    return;
  }
  const directives = ["public", "max-age=" + policy.revalidate];
  if (policy.stale) directives.push("stale-while-revalidate=" + policy.stale);
  directives.push("stale-if-error=" + (policy.staleIfError ?? 0));
  c.header("Cache-Control", "public, max-age=" + (policy.browser ?? 0));
  c.header("CDN-Cache-Control", directives.join(", "));
  if (vary.length) c.header("Vary", vary.join(", "));
  if (policy.tags) c.header("Cache-Tag", policy.tags.join(","));
}

interface WorkersCache<T> {
  invalidate(options: { tags: string[] } | { pathPrefixes: string[] }): Promise<T>;
  purge(options: { tags: string[] } | { pathPrefixes: string[] }): Promise<T>;
}

// Workers selects path prefixes. Only local store selectors use exact paths.
export function workersCache<T>(cache: WorkersCache<T>) {
  function options(selector: Selector) {
    validateSelector(selector);
    return "path" in selector ? { pathPrefixes: [selector.path] } : { tags: [...selector.tags] };
  }
  return { invalidate: (selector: Selector) => cache.invalidate(options(selector)), purge: (selector: Selector) => cache.purge(options(selector)) };
}
