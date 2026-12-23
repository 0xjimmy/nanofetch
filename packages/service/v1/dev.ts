import { config } from "./build";
import { dev, preview } from "./lib/preact/build";
import { handleGatewayRequest } from "./src/gateway/router.ts";
import { createMemoryGatewayStore } from "./src/gateway/store.ts";

const production = Bun.argv.includes("--preview");
const hostname = Bun.env.HOST || "127.0.0.1";
const port = Number(Bun.env.PORT || (production ? 4173 : 5173));
const store = await createMemoryGatewayStore();
setInterval(() => store.tick(), 1000).unref();

async function prepare() {
  // A change to ui.css triggers the source watcher. Skip identical writes.
  const css = await Bun.$`tailwindcss -i ./src/web/index.css --minify`.text();
  const file = Bun.file(config.entries.style);
  if (!await file.exists() || await file.text() !== css) await Bun.write(file, css);
}

async function intercept(request: Request) {
  if (new URL(request.url).pathname.startsWith("/v1/")) return handleGatewayRequest(request, { store });
}

async function servePreview() {
  // The starter only exposes intercept in dev. Forward page requests in process.
  const pages = await preview({ port: 0, env: { store } });
  return Bun.serve({
    hostname, port, development: false,
    async fetch(request) {
      return await intercept(request) ?? pages.fetch(request);
    },
  });
}

const server = production
  ? await servePreview()
  : (await dev({ ...config, hostname, port, prepare, intercept, env: { store } })).server;
console.log(server.url.href);
