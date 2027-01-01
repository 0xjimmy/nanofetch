import { execFileSync } from "node:child_process";
import { unstable_dev } from "wrangler";
import { gatewayConfig, loadConfig } from "./nf/config.ts";
import { applyLocalD1Migrations, service, state, workerConfig } from "./nf/d1.ts";

export async function startWorker() {
  const { config } = loadConfig();
  const { MPP_SECRET_KEY, NANOFETCH_COLLECTOR_TOKEN } = process.env;
  const scheduled = config.tracked.some(feed => feed.intervalSeconds);
  const port = Number(process.env.WORKER_PORT || 8787);
  // The Worker imports the bundled SSR entry. Bun watches the UI separately.
  execFileSync("bun", ["run", "build"], { cwd: service, stdio: "inherit" });
  applyLocalD1Migrations(state);
  const worker = await unstable_dev(service + "/src/cloudflare/worker.ts", {
    config: workerConfig, ip: "127.0.0.1", port, inspectorPort: 0, envFiles: [],
    local: true, persist: true, persistTo: state, logLevel: "warn",
    vars: {
      NANOFETCH_GATEWAY_CONFIG: JSON.stringify(gatewayConfig(config)),
      ...(MPP_SECRET_KEY ? { MPP_SECRET_KEY } : {}),
      ...(NANOFETCH_COLLECTOR_TOKEN ? { NANOFETCH_COLLECTOR_TOKEN } : {}),
    },
    experimental: {
      testScheduled: scheduled, forceLocal: true, disableDevRegistry: true,
      disableExperimentalWarning: true, watch: true, showInteractiveDevSession: false,
    },
  });
  const origin = "http://127.0.0.1:" + worker.port;
  console.log("[wrangler]", origin);
  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      const response = await worker.fetch("/cdn-cgi/local/scheduled");
      if (!response.ok) throw new Error("Worker returned " + response.status);
      await response.body?.cancel();
    } catch (error) {
      console.warn("Local schedule failed", error instanceof Error ? error.message : error);
    } finally {
      running = false;
    }
  }
  const timer = scheduled ? setInterval(tick, 60_000) : undefined;
  if (scheduled) void tick();
  return {
    origin,
    stop() {
      clearInterval(timer);
      return worker.stop();
    },
  };
}
