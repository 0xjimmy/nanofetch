import { dev, preview } from "./preact/build";

const previewMode = Bun.argv.includes("--preview");
const prod = Bun.argv.includes("--prod") || Bun.env.NANOFETCH_DEV_MODE === "prod";
const localOrigin = Bun.env.NANOFETCH_LOCAL_ORIGIN || "http://127.0.0.1:8787";
const apiOrigin = Bun.env.NANOFETCH_API_ORIGIN || (prod ? "https://nanofetch.dev" : localOrigin);
const hostname = Bun.env.HOST || "127.0.0.1";
const port = Number(Bun.env.PORT || (previewMode ? 4173 : 5173));

async function prepare(style: string) {
  // A change to ui.css triggers the source watcher. Skip identical writes.
  const css = await Bun.$`tailwindcss -i ./src/ui/styles/index.css --minify`.text();
  const file = Bun.file(style);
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
  const url = new URL(apiOrigin);
  const local = !prod && url.origin === new URL(localOrigin).origin;
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Set NANOFETCH_API_ORIGIN to an HTTP or HTTPS origin without credentials.");
  }
  console.log(`Gateway: ${url.origin}`);
  return async (request: Request) => {
    const { pathname, search, origin } = new URL(request.url);
    const headers = proxyHeaders(request.headers);
    // Preserve same-origin checks across the local Bun to Worker port change.
    if (local && headers.has("Origin")) {
      if (headers.get("Origin") !== origin) return new Response(null, { status: 403 });
      headers.set("Origin", url.origin);
    }
    try {
      const response = await fetch(url.origin + pathname + search, {
        method: request.method, headers, body: request.body,
        redirect: "manual", decompress: false, signal: AbortSignal.timeout(local ? 35_000 : 15_000),
      });
      return new Response(response.body, { status: response.status, headers: proxyHeaders(response.headers) });
    } catch {
      return Response.json({ error: { code: "UNAVAILABLE", message: "The gateway is unavailable." } },
        { status: 503, headers: { "Cache-Control": "private, no-store" } });
    }
  };
}

const gateway = remoteGateway();
const env = { gateway, remote: true };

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

async function serveDev() {
  const { config } = await import("./build");
  const { server } = await dev({
    ...config, hostname, port, intercept, env, watch: ["src", "../sdk/src"],
    prepare: () => prepare(config.entries.style),
  });
  return server;
}

const server = previewMode ? await servePreview() : await serveDev();
console.log(server.url.href);
