import { build } from "./preact/build";

export const entries = {
  rail: "./src/rail.ts",
  client: "./src/client.ts",
  verifier: "./src/routes/playground/verifier.worker.ts",
  style: "./src/ui/styles/ui.css",
};

export const config = {
  entry: "./src/app.tsx", entries, splitting: ["client"], publicPaths: ["/fonts/*"],
  staticMaxAge: 30, validateLinks: true, validateRuntimeLinks: true,
};

if (import.meta.main) await build(config);
