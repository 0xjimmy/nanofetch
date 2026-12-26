import { loadConfig, publicAccess } from "../../../scripts/nf/config.ts";
import { config } from "./build";
import { dev, preview } from "./preact/build";
import { handleApiRequest } from "../src/routes/api/index.ts";
import { createMemoryGatewayStore } from "../src/cloudflare/store.ts";

const previewMode = Bun.argv.includes("--preview");
const remote = Bun.argv.includes("--prod") || Bun.env.NANOFETCH_DEV_MODE === "prod";
const hostname = Bun.env.HOST || "127.0.0.1";
const port = Number(Bun.env.PORT || (previewMode ? 4173 : 5173));

async function prepare() {
  // A change to ui.css triggers the source watcher. Skip identical writes.
  const css = await Bun.$`tailwindcss -i ./src/ui/styles/index.css --minify`.text();
  const file = Bun.file(config.entries.style);
  if (!await file.exists() || await file.text() !== css) await Bun.write(file, css);
}

function proxyHeaders(source: Headers) {
  const headers = new Headers(source);
  const connection = headers.get("connection")?.split(",") ?? [];
  for (const name of [
    "host", "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection",
    "te", "trailer", "transfer-encoding", "upgrade", ...connection,
  ]) {
    if (name.trim()) headers.delete(name.trim());
  }
  return headers;
}

function remoteGateway() {
  const url = new URL(Bun.env.NANOFETCH_API_ORIGIN || Bun.env.NANOFETCH_PROD_URL || "https://nanofetch.dev");
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Set NANOFETCH_API_ORIGIN to an HTTP or HTTPS origin without credentials.");
  }
  console.log(`Remote API: ${url.origin}`);
  return async (request: Request) => {
    const { pathname, search } = new URL(request.url);
    try {
      const response = await fetch(url.origin + pathname + search, {
        method: request.method, headers: proxyHeaders(request.headers), body: request.body,
        redirect: "manual", decompress: false, signal: AbortSignal.timeout(15_000),
      });
      return new Response(response.body, { status: response.status, headers: proxyHeaders(response.headers) });
    } catch {
      return Response.json({ error: { code: "UNAVAILABLE", message: "The remote gateway is unavailable." } },
        { status: 503, headers: { "Cache-Control": "private, no-store" } });
    }
  };
}

async function localGateway() {
  const access = publicAccess(loadConfig().config);
  const store = await createMemoryGatewayStore();
  setInterval(() => store.tick(), 1000).unref();
  const ec2 = Bun.env.NANOFETCH_EC2_URL && new URL("/health", Bun.env.NANOFETCH_EC2_URL);
  return async (request: Request) => {
    if (ec2 && new URL(request.url).pathname === "/api/health") {
      const reachable = await fetch(ec2, {
        signal: AbortSignal.timeout(1000), redirect: "error",
      }).then(async response => {
        const health: unknown = await response.json();
        return response.ok && typeof health === "object" && health !== null && "ok" in health && health.ok === true;
      }).catch(() => false);
      store.health.collector = reachable ? "mock-ec2" : "unreachable";
    }
    return handleApiRequest(request, store, access);
  };
}

const gateway = remote ? remoteGateway() : await localGateway();
const env = { gateway, remote };

async function intercept(request: Request) {
  if (new URL(request.url).pathname.startsWith("/api/")) return gateway(request);
}

async function servePreview() {
  const pages = await preview({ port: 0, env });
  return Bun.serve({
    hostname, port, development: false,
    async fetch(request) {
      return await intercept(request) ?? pages.fetch(request);
    },
  });
}

const server = previewMode
  ? await servePreview()
  : (await dev({ ...config, hostname, port, prepare, intercept, env, watch: ["src", "../sdk/src"] })).server;
console.log(server.url.href);
