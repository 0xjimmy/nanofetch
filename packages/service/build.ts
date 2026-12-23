import { build } from "./lib/preact/build";

export const entries = {
  client: "./src/web/client.ts",
  verifier: "./src/web/verifier.worker.ts",
  style: "./src/web/ui.css",
};

export const config = { entry: "./src/web/app.tsx", entries, splitting: ["client"], validateLinks: true, validateRuntimeLinks: true };

if (import.meta.main) await build(config);
