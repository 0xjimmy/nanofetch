import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const gateway = process.env["VITE_GATEWAY_TARGET"] || "http://127.0.0.1:8787";

export default defineConfig({
  root: decodeURIComponent(new URL(".", import.meta.url).pathname),
  plugins: [react()],
  server: {
    proxy: {
      "/v1": { target: gateway, changeOrigin: false },
      "/api": { target: gateway, changeOrigin: false },
      "/openapi.json": { target: gateway, changeOrigin: false },
      "/llms.txt": { target: gateway, changeOrigin: false },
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
