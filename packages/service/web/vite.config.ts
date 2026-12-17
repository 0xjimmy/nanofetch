import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { VARIANT_CONFIG } from "../src/config/variant.generated.ts";
import { pages } from "./src/lib/navigation.ts";

const gateway = process.env["VITE_GATEWAY_TARGET"] || "http://127.0.0.1:8787";

export default defineConfig({
  root: decodeURIComponent(new URL(".", import.meta.url).pathname),
  plugins: [react(), tailwindcss(), {
    name: "public-page-metadata",
    apply: "build",
    generateBundle: {
      order: "post",
      handler(_, bundle) {
        const domain = VARIANT_CONFIG.productionDomain;
        if (!domain) return;
        const origin = new URL(`https://${domain}`).origin;
        const index = bundle["index.html"];
        if (index?.type !== "asset" || typeof index.source !== "string") throw new Error("Missing web index");
        const template = index.source;
        const locations = [];
        // Workers Assets serves /docs.html at /docs. Crawlers need metadata before React loads.
        for (const { path, title } of pages) {
          if (path === "/admin") continue;
          const url = origin + path;
          locations.push(`<url><loc>${url}</loc></url>`);
          const heading = path === "/" ? "NanoFetch | Verifiable HTTPS Oracle" : `${title} | NanoFetch`;
          const source = template.replace(/<title>.*?<\/title>/, `<title>${heading}</title>
    <link rel="canonical" href="${url}" />
    <meta property="og:url" content="${url}" />
    <meta property="og:title" content="${heading}" />
    <meta property="og:type" content="website" />
    <meta property="og:image" content="${origin}/nanofetch-logo-card.png" />
    <meta name="twitter:card" content="summary_large_image" />`);
          if (path === "/") index.source = source;
          else this.emitFile({ type: "asset", fileName: path.slice(1) + ".html", source });
        }
        this.emitFile({ type: "asset", fileName: "sitemap.xml",
          source: `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${locations.join("")}</urlset>\n` });
        this.emitFile({ type: "asset", fileName: "robots.txt",
          source: `User-agent: *\nDisallow: /admin\nDisallow: /api/auth/\nSitemap: ${origin}/sitemap.xml\n` });
      },
    },
  }],
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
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
