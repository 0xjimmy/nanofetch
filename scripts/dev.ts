import { spawn } from "node:child_process";
import { delimiter, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";

const { values: { only, prod } } = parseArgs({
  options: { only: { type: "string" }, prod: { type: "boolean" } },
});
const remote = prod || process.env.NANOFETCH_DEV_MODE === "prod";
if (only !== undefined && only !== "service") throw new Error("Use --only service to start Bun alone.");

const env: NodeJS.ProcessEnv = { ...process.env, PATH: resolve("packages/service/node_modules/.bin") + delimiter + process.env.PATH };
const worker = !only && !remote ? await (await import("./local-worker.ts")).startWorker() : undefined;
if (worker) env.NANOFETCH_LOCAL_ORIGIN = worker.origin;

// Keep Bun in the foreground process group so Ctrl+C also stops the watcher.
const service = spawn(
  "bun", ["--watch", "tooling/dev.ts", ...(remote ? ["--prod"] : [])],
  { cwd: "packages/service", env, stdio: ["ignore", "pipe", "pipe"] },
);
let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  service.kill("SIGTERM");
  void worker?.stop();
}
process.prependOnceListener("SIGINT", shutdown);
process.prependOnceListener("SIGTERM", shutdown);

for (const [stream, output] of [[service.stdout, process.stdout], [service.stderr, process.stderr]] as const) {
  createInterface({ input: stream }).on("line", line => output.write(`[service] ${line}\n`));
}
service.on("error", error => {
  console.error("[service]", error.message);
  process.exitCode = 1;
  shutdown();
});
service.on("exit", code => {
  if (!stopping) process.exitCode = code ?? 1;
  shutdown();
});
