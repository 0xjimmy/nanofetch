import { lstat, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import type { Hono } from "hono";
import { cacheBypassReason, shareable } from "../cache/http";
import { buildRequest, getPrerender } from "../server/plan";

type App = Pick<Hono, "request" | "routes">;
type Filter = (path: string) => boolean;
export interface PrerenderOptions {
  outDir: string;
  site?: string;
  paths?: readonly string[];
  concurrency?: number;
  retries?: number;
  timeout?: number;
  include?: Filter;
  exclude?: Filter;
  discover?: Filter;
  validateLinks?: boolean;
  validateRuntimeLinks?: boolean;
  runtimeLinkEnv?: object;
  sitemap?: boolean;
  maxPages?: number;
  reuse?: { key: string; directory: string };
}
export interface PrerenderResult {
  path: string;
  file: string;
  bytes: number;
  dependencies: string[];
  reused: boolean;
}

function segment(value: string) {
  if (!value || /[\p{Cc}\\/%?#:*"<>|]|^\.|[. ]$/u.test(value) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(value)) throw new Error("Unsafe path segment " + value);
  return value.normalize("NFC");
}

function pathname(path: string) {
  if (path === "/") return path;
  if (!path.startsWith("/") || path.includes("//")) throw new Error("Invalid path " + path);
  return (
    "/" +
    path
      .slice(1)
      .replace(/\/$/, "")
      .split("/")
      .map((part) => segment(decodeURIComponent(part)))
      .join("/")
  );
}

function expand(pattern: string, params: Record<string, string>) {
  const keys = new Set<string>();
  const path = pattern
    .split("/")
    .map((part) => {
      if (!part.startsWith(":")) return part;
      const name = part.slice(1);
      if (!Object.hasOwn(params, name)) throw new Error("Missing parameter " + name + " for " + pattern);
      keys.add(name);
      return segment(params[name]!);
    })
    .join("/");
  if (Object.keys(params).length !== keys.size) throw new Error("Unexpected parameters for " + pattern);
  return path;
}

function links(body: Uint8Array, base: URL) {
  const dependencies = new Set<string>();
  const anchors = new Set<string>();
  const parser = new HTMLRewriter();
  for (const attribute of ["href", "src"]) {
    parser.on("[" + attribute + "]", {
      element(element) {
        const raw = element.getAttribute(attribute);
        if (!raw || raw.startsWith("#")) return;
        const url = new URL(raw, base);
        if (url.origin !== base.origin || url.search || url.protocol !== base.protocol) return;
        const path = pathname(url.pathname);
        dependencies.add(path);
        if (element.tagName === "a" && !element.hasAttribute("download")) anchors.add(path);
      },
    });
  }
  parser.transform(new TextDecoder().decode(body));
  return { dependencies: [...dependencies], anchors };
}

function expectedType(url: URL, html: boolean, type: string | undefined) {
  if (html) return type === "text/html";
  if (url.pathname.endsWith(".txt")) return !type || type === "text/plain";
  if (!type || type === "text/html") return false;
  if (url.pathname.endsWith(".json")) return type === "application/json" || type.endsWith("+json");
  if (/\.(xml|rss|atom)$/.test(url.pathname)) return type.endsWith("/xml") || type.endsWith("+xml");
  return true;
}

async function request(app: App, url: URL, html: boolean, timeout: number, declared: boolean) {
  const signal = AbortSignal.timeout(timeout);
  const req = new Request(url, { signal });
  if (declared) buildRequest(req);
  if (!declared && cacheBypassReason(req)) throw new Error("Private path");
  const read = async () => {
    const response = await app.request(req);
    const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (response.status !== 200 || !shareable(response.headers, []) || response.headers.has("content-encoding") || !expectedType(url, html, type)) {
      void response.body?.cancel().catch(() => {});
      throw new Error("Cannot export response " + response.status + " " + type);
    }
    const body = await response.bytes();
    if (html && !/<\/html>\s*$/i.test(new TextDecoder().decode(body.slice(-128)))) throw new Error("Incomplete HTML");
    return body;
  };
  return Promise.race([read(), new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))]);
}

async function render(app: App, url: URL, html: boolean, declared: boolean, { reuse, retries = 0, timeout = 30000 }: PrerenderOptions) {
  const cache = reuse && join(reuse.directory, Bun.CryptoHasher.hash("sha256", JSON.stringify([reuse.key, url.href, declared]), "hex"));
  if (cache && (await Bun.file(cache).exists())) return { body: await Bun.file(cache).bytes(), reused: true };
  let body: Uint8Array;
  for (let attempt = 0; ; attempt++) {
    try {
      body = await request(app, url, html, timeout, declared);
      break;
    } catch (error) {
      if (attempt >= retries) throw error;
    }
  }
  if (cache) {
    const temp = cache + "." + crypto.randomUUID();
    await Bun.write(temp, body);
    await rename(temp, cache);
  }
  return { body, reused: false };
}

export async function prerender(app: App, options: PrerenderOptions): Promise<PrerenderResult[]> {
  const { outDir, site = "https://localhost", concurrency = 4, maxPages = 10000, reuse } = options;
  const origin = new URL(site);
  if (!/^https?:$/.test(origin.protocol) || origin.href !== origin.origin + "/") throw new Error("Expected an HTTP site origin");
  for (const [value, min, max] of [
    [concurrency, 1, 128],
    [maxPages, 1, 1000000],
    [options.retries ?? 0, 0, 10],
    [options.timeout ?? 30000, 1, 2147483647],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new RangeError("Invalid prerender limit");
  }
  if (reuse && (!reuse.key.trim() || (resolve(reuse.directory) + sep).startsWith(resolve(outDir) + sep))) throw new Error("Provide a reuse key and a private cache directory");
  const files = new Set<string>();
  const occupied = new Set<string>();
  async function reserve(prefix = "") {
    for (const entry of await readdir(join(outDir, prefix), { withFileTypes: true })) {
      const file = prefix + entry.name;
      if (entry.isSymbolicLink()) throw new Error("Unsafe asset link " + file);
      occupied.add(file.toLowerCase());
      if (entry.isDirectory()) await reserve(file + "/");
      else files.add("/" + file);
    }
  }
  if (!(await lstat(outDir)).isDirectory()) throw new Error("Expected an output directory");
  await reserve();

  const queue: string[] = [];
  const paths = new Set<string>();
  function add(raw: string, discovered = false) {
    const path = pathname(raw);
    if ((options.include && !options.include(path)) || options.exclude?.(path)) return;
    if (discovered && (paths.has(path) || files.has(path))) return;
    if (paths.has(path) || files.has(path) || /^\/(assets|_headers|_redirects|_worker\.js|_routes\.json)(\/|$)/i.test(path)) throw new Error("Duplicate or reserved path " + path);
    if (paths.size >= maxPages) throw new Error("Prerender limit reached at " + path);
    paths.add(path);
    queue.push(path);
  }
  for (const { method, path, handler } of app.routes) {
    if (method !== "GET") continue;
    const plan = getPrerender(handler);
    if (plan === true) add(path);
    else if (plan) for (const params of await plan.params()) add(expand(path, params));
  }
  const declared = new Set(paths);
  for (const path of options.paths ?? []) add(path);

  const results: PrerenderResult[] = [];
  const written: string[] = [];
  const pages: string[] = [];
  const anchorsToCheck = new Set<string>();
  async function save(path: string, file: string, body: Uint8Array, dependencies: string[], reused: boolean) {
    if (occupied.has(file.toLowerCase())) throw new Error("Output collision " + file);
    occupied.add(file.toLowerCase());
    const target = join(outDir, file);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, body, { flag: "wx" });
    written.push(target);
    results.push({ path, file, bytes: body.byteLength, dependencies, reused });
  }
  async function generate(path: string) {
    try {
      const url = new URL(path, origin);
      const html = !/\.[^/]+$/.test(path) || path.endsWith(".html");
      const file = html && !path.endsWith(".html") ? (path === "/" ? "" : path.slice(1) + "/") + "index.html" : path.slice(1);
      const { body, reused } = await render(app, url, html, declared.has(path), options);
      const { dependencies, anchors } = html ? links(body, url) : { dependencies: [], anchors: [] };
      if (html) pages.push(path);
      for (const link of anchors) {
        anchorsToCheck.add(link);
        if (options.discover?.(link)) add(link, true);
      }
      await save(path, file, body, dependencies, reused);
    } catch (error) {
      throw new Error("Prerender failed for " + path + " — " + String(error), { cause: error });
    }
  }
  try {
    for (let index = 0; index < queue.length;) {
      const batch = queue.slice(index, index + concurrency);
      const outcomes = await Promise.allSettled(batch.map(generate));
      for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;
      index += batch.length;
    }
    if (options.sitemap) {
      const entries = pages.sort().map((path) => "<url><loc>" + new URL(path, origin).href.replaceAll("&", "&amp;") + "</loc></url>");
      await save(
        "/sitemap.xml",
        "sitemap.xml",
        new TextEncoder().encode('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' + entries.join("") + "</urlset>"),
        [],
        false,
      );
      paths.add("/sitemap.xml");
    }
    if (options.validateLinks)
      for (const result of results)
        for (const link of result.dependencies) {
          if (paths.has(link) || files.has(link)) continue;
          // Hybrid builds can link to a live Hono page without exporting a stale copy.
          if (options.validateRuntimeLinks && anchorsToCheck.has(link)) {
            const response = await app.request(new URL(link, origin).href, undefined, options.runtimeLinkEnv);
            await response.body?.cancel();
            if (response.status === 200 && response.headers.get("content-type")?.startsWith("text/html")) {
              paths.add(link);
              continue;
            }
          }
          throw new Error("Missing link " + link + " from " + result.path);
        }
    return results.sort((a, b) => a.path.localeCompare(b.path));
  } catch (error) {
    await Promise.all(written.map((target) => rm(target, { force: true })));
    throw error;
  }
}
