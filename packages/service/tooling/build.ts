import { createMemoryGatewayStore } from "../src/cloudflare/store";
import { handleApiRequest } from "../src/routes/api";
import { build } from "./preact/build";

export const entries = {
  rail: "./src/rail.ts",
  client: "./src/client.ts",
  verifier: "./src/routes/playground/verifier.worker.ts",
  style: "./src/ui/styles/ui.css",
};

// The build checks dynamic links without embedding their responses in static pages.
let fixtures: ReturnType<typeof createMemoryGatewayStore> | undefined;
export const config = {
  runtimeLinkEnv: { remote: false, gateway: (request: Request) => handleApiRequest(request, fixtures ??= createMemoryGatewayStore()) },
  entry: "./src/app.tsx", entries, splitting: ["client"], publicPaths: ["/fonts/*"],
  staticMaxAge: 30, validateLinks: true, validateRuntimeLinks: true,
};

if (import.meta.main) await build(config);
