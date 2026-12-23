import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { cleanBuildOutputDir, getWorkerAssetsDir, getWorkerBundleDir, writeAssets, writeRootConfig, writeWorkerConfig } from "@cloudflare/build-output-utils";
import { loadAndParseConfig } from "@cloudflare/config";

async function staticHeaders(root) {
  const manifest = join(root, "dist/manifest.json");
  if (!existsSync(manifest)) return;
  const { staticMaxAge, files } = JSON.parse(await readFile(manifest, "utf8"));
  const publicDir = getWorkerAssetsDir(root);
  const headers = join(publicDir, "_headers");
  if (staticMaxAge === undefined || existsSync(headers)) return;
  if (!Number.isSafeInteger(staticMaxAge) || staticMaxAge < 0) throw new RangeError("Invalid staticMaxAge");
  let rules = "/*\n  Cache-Control: public, max-age=" + staticMaxAge + "\n";
  // A user can also copy unversioned files into /assets. Only mark the directory immutable when the build owns every file.
  const generated = new Set(files.map((file) => file.path));
  if (generated.size && (await readdir(join(publicDir, "assets"))).every((name) => generated.has("/assets/" + name))) {
    rules += "/assets/*\n  ! Cache-Control\n  Cache-Control: public, max-age=31536000, immutable\n";
  }
  await writeFile(headers, rules);
}

export async function packageCloudflare(root = process.cwd()) {
  const buildContext = { isPreview: false, mode: undefined };
  const { config } = await loadAndParseConfig(resolve(root, "cloudflare.config.ts"), buildContext);
  const { worker, containers, ...settings } = config;
  const entry = resolve(root, "dist/server/index.js");
  if (containers?.length || !worker?.entrypoint || resolve(root, worker.entrypoint) !== entry) {
    throw new Error("Configure one Worker with entrypoint ./dist/server/index.js");
  }
  await cleanBuildOutputDir(root);
  try {
    const bundle = getWorkerBundleDir(root);
    await mkdir(bundle, { recursive: true });
    await copyFile(entry, join(bundle, "index.js"));
    await writeAssets({ root, sourceDirectory: join(root, "dist/public") });
    await staticHeaders(root);
    await writeWorkerConfig({ root, config: worker, manifest: { type: "complete", mainModule: "index.js", modules: { "index.js": { type: "esm" } } } });
    await writeRootConfig({ root, settings, buildContext });
  } catch (error) {
    await cleanBuildOutputDir(root);
    throw error;
  }
}
