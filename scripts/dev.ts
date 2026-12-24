import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";

const { values: { only, prod } } = parseArgs({
  options: { only: { type: "string" }, prod: { type: "boolean" } },
});
const remote = prod || process.env.NANOFETCH_DEV_MODE === "prod";
if (only !== undefined && only !== "service" && only !== "ec2") {
  throw new Error("Use --only service or --only ec2.");
}
if (prod && only === "ec2") throw new Error("The EC2 stub runs only in local mode.");

function startCollector() {
  const port = Number(process.env.EC2_PORT || 8080);
  const server = createServer((request, response) => {
    const path = request.url?.split("?", 1)[0];
    response.setHeader("Content-Type", "application/json");
    if (request.method === "GET" && path === "/health") {
      response.end(JSON.stringify({ ok: true, mode: "mock-ec2", enclaveConnected: false }));
    } else if (request.method === "POST" && path === "/observe") {
      response.writeHead(501).end(JSON.stringify({
        error: { code: "NOT_CONNECTED", message: "Local EC2/TEE stub is not connected to AWS Nitro." },
      }));
    } else {
      response.writeHead(404).end(JSON.stringify({ error: { code: "NOT_FOUND", message: "Unknown route." } }));
    }
  });
  return server.listen(port, "127.0.0.1");
}

const collector = only === "ec2" || (!only && !remote) ? startCollector() : undefined;
const env = { ...process.env };
if (collector) {
  await once(collector, "listening");
  const address = collector.address();
  if (!address || typeof address === "string") throw new Error("Missing EC2 listener address.");
  env.NANOFETCH_EC2_URL = `http://127.0.0.1:${address.port}`;
  console.log(`[ec2] ${env.NANOFETCH_EC2_URL}`);
}

// Bun runs a watcher below the package script. Signal both processes on shutdown.
const grouped = process.platform !== "win32";
const service = only === "ec2" ? undefined : spawn(
  "bun", ["--cwd", "packages/service", "run", remote ? "dev:prod" : "dev"],
  { env, detached: grouped, stdio: ["ignore", "pipe", "pipe"] },
);
let stopping = false;
function shutdown(signal: NodeJS.Signals) {
  if (stopping) return;
  stopping = true;
  collector?.close();
  collector?.closeAllConnections();
  if (service?.pid && service.exitCode === null && service.signalCode === null) {
    if (grouped) process.kill(-service.pid, signal);
    else service.kill(signal);
  }
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

if (service) {
  for (const [stream, output] of [[service.stdout, process.stdout], [service.stderr, process.stderr]] as const) {
    createInterface({ input: stream }).on("line", line => output.write(`[service] ${line}\n`));
  }
  service.on("error", error => {
    console.error("[service]", error.message);
    process.exitCode = 1;
    shutdown("SIGTERM");
  });
  service.on("exit", code => {
    if (!stopping) process.exitCode = code ?? 1;
    shutdown("SIGTERM");
  });
}
