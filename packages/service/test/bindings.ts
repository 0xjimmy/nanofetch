import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestHarness, getPlatformProxy } from "wrangler";
import { gatewayConfig, loadConfig } from "../../../scripts/nf/config.ts";
import type { GatewayConfig, WorkerEnv } from "../src/cloudflare/config.ts";
import { createApiApp } from "../src/routes/api/index.ts";

const root = join(import.meta.dir, "..");
export const { config } = loadConfig("nanofetch.config.json");
export const origin = "https://gateway.example.com";
export const allowedOrigin = "https://app.example.com";

export async function ensureBuild() {
  if (!await Bun.file(join(root, "dist/server/index.js")).exists()) await Bun.$`bun run build`.cwd(root);
}

// getPlatformProxy cannot run a Durable Object exported by the same Worker.
async function platform(settings: GatewayConfig, coordinator: boolean) {
  if (coordinator) {
    await ensureBuild();
    const harness = createTestHarness({ root, workers: [{
      configPath: "wrangler.jsonc", vars: {
        NANOFETCH_GATEWAY_CONFIG: JSON.stringify(settings),
        ...(settings.pool && { NANOFETCH_POOL_CONFIG: JSON.stringify(settings.pool) }),
      },
    }] });
    try {
      await harness.listen();
      return { env: await harness.getWorker<WorkerEnv>().getEnv(), dispose: () => harness.close() };
    } catch (error) {
      await harness.close();
      throw error;
    }
  }
  const dir = await mkdtemp(join(tmpdir(), "nf-storage-"));
  try {
    const configPath = join(dir, "wrangler.json");
    const { name, compatibility_date, d1_databases, r2_buckets, kv_namespaces } =
      await Bun.file(join(root, "wrangler.jsonc")).json();
    await Bun.write(configPath, JSON.stringify({ name, compatibility_date, d1_databases, r2_buckets, kv_namespaces }));
    const proxy = await getPlatformProxy<Pick<WorkerEnv, "SERVICE_DB" | "EVIDENCE_BUCKET" | "PREVIEW_CACHE">>({
      configPath, persist: false, remoteBindings: false,
    });
    return { env: {
      ...proxy.env,
      get POOL_COORDINATOR(): never { throw new Error("This test needs the Worker harness."); },
    }, dispose: proxy.dispose };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function bindings({
  settings = gatewayConfig(config, { corsOrigins: [allowedOrigin] }), coordinator = false,
}: { settings?: GatewayConfig; coordinator?: boolean } = {}) {
  const { env, dispose } = await platform(settings, coordinator);
  try {
    const db = env.SERVICE_DB;
    const sql = (await Promise.all(["0001_init.sql", "0002_pool.sql"].map(file => Bun.file(join(root, "migrations", file)).text()))).join("\n");
    await db.batch(sql.split(";").filter(s => s.trim()).map(s => db.prepare(s)));
    const api = createApiApp();
    const worker: WorkerEnv = Object.assign(env, {
      NANOFETCH_GATEWAY_CONFIG: settings, ...(settings.pool && { NANOFETCH_POOL_CONFIG: JSON.stringify(settings.pool) }),
    });
    const gateway = async (request: Request) => api.fetch(request, worker);
    const request = (path: string, init?: RequestInit) => gateway(new Request(origin + "/api/" + path, init));
    return { env: worker, db, settings, gateway, request, [Symbol.asyncDispose]: dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
