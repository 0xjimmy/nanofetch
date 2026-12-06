import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const gateway = "http://127.0.0.1:8787";

export default defineConfig({
  root: decodeURIComponent(new URL(".", import.meta.url).pathname),
  plugins: [react()],
  server: {
    proxy: {
      "/v1": { target: gateway, changeOrigin: true },
      "/openapi.json": { target: gateway, changeOrigin: true },
      "/llms.txt": { target: gateway, changeOrigin: true },
    },
  },
  worker: {
    format: "es",
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    // Viem's chains barrel includes a Node-only Tempo worker. The EVM console does not use it.
    rolldownOptions: { external: ["node:worker_threads"] },
  },
});
