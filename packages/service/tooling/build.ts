import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPlatformProxy } from "wrangler";
import { gatewayConfig, loadConfig } from "../../../scripts/nf/config.ts";
import { createApiApp } from "../src/routes/api/index.ts";
import type { WorkerEnv } from "../src/cloudflare/config.ts";
import { build } from "./preact/build";

export const entries = {
  rail: "./src/rail.ts",
  client: "./src/client.ts",
  verifier: "./src/routes/playground/verify-worker.ts",
  style: "./src/ui/styles/ui.css",
};

export const config = {
  entry: "./src/app.tsx",
  entries,
  splitting: ["client"],
  publicPaths: ["/fonts/*"],
  staticMaxAge: 30,
  validateLinks: true,
};

async function buildWithLinkValidation() {
  const root = join(import.meta.dir, "..");
  const directory = await mkdtemp(join(tmpdir(), "nf-build-"));
  try {
    const configPath = join(directory, "wrangler.json");
    const { name, compatibility_date, d1_databases, r2_buckets, kv_namespaces } =
      await Bun.file(join(root, "wrangler.jsonc")).json();
    await Bun.write(configPath, JSON.stringify({ name, compatibility_date, d1_databases, r2_buckets, kv_namespaces }));
    const proxy = await getPlatformProxy<Omit<WorkerEnv, "POOL_COORDINATOR" | "NANOFETCH_GATEWAY_CONFIG">>({
      configPath, persist: false,
    });
    try {
      const sql = (await Promise.all(["0001_init.sql", "0002_pool.sql"].map(file => Bun.file(join(root, "migrations", file)).text()))).join("\n");
      await proxy.env.SERVICE_DB.batch(sql.split(";").filter(s => s.trim()).map(s => proxy.env.SERVICE_DB.prepare(s)));
      const api = createApiApp();
      const env = {
        ...proxy.env,
        NANOFETCH_GATEWAY_CONFIG: gatewayConfig(loadConfig().config),
      } as WorkerEnv;
      await build({
        ...config,
        validateRuntimeLinks: true,
        runtimeLinkEnv: {
          remote: false,
          gateway: (request: Request) => Promise.resolve(api.fetch(request, env)),
        },
      });
    } finally {
      await proxy.dispose();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

if (import.meta.main) await buildWithLinkValidation();
