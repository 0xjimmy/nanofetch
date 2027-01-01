import { isBuiltin } from "node:module";
import { resolve } from "node:path";

export interface BundleOptions {
  entry: string;
  entries?: Readonly<Record<string, string>>;
  /** Split all entries (default), none, named entries, or independent groups of named entries. */
  splitting?: boolean | readonly string[] | readonly (readonly string[])[];
  publicPaths?: readonly string[];
  minify?: boolean;
  sourcemap?: boolean;
  target?: "fetch" | "bun" | "node";
}

export interface Asset {
  path: string;
  bytes: number;
  gzip: number;
  imports: string[];
}

export type AssetMap<T extends Record<string, string>> = { readonly [Key in keyof T]: string };

function checkInputs(meta: Bun.BuildMetafile, target: "browser" | NonNullable<BundleOptions["target"]>) {
  const browser = target === "browser";
  const runtimes = new Set<string>();
  for (const [path, input] of Object.entries(meta.inputs)) {
    const file = path.replaceAll("\\", "/");
    if (/(^|\/)(react|react-dom|preact\/compat)(\/|$)/.test(file)) throw new Error("This build requires native Preact: " + file);
    if (/(^|\/)preact\/dist\/preact\.[cm]?js$/.test(file)) runtimes.add(file);
    if (/(^|\/)\.env(\.|$)/.test(file)) throw new Error("Keep environment files outside application bundles: " + file);
    if (browser && /(?:\.server\.[cm]?[jt]sx?$|\/server\/|\/preact-render-to-string\/)/.test("/" + file)) throw new Error("Server input in browser bundle: " + file);
    for (const item of input.imports) {
      const name = item.original ?? item.path;
      const subpath = name.startsWith("@0xjimmy/preact/")
        ? name.slice("@0xjimmy/preact/".length)
        : (item.path
            .replaceAll("\\", "/")
            .match(/(?:^|\/)tooling\/preact\/(.+)/)?.[1]
            ?.replace(/\.[cm]?[jt]sx?$/, "") ?? "");
      if (/^(?:build|cloudflare|cache\/file)(?:\/|$)/.test(subpath) || /^@cloudflare\/(build-output-utils|config)$/.test(name))
        throw new Error("Build input in application bundle: " + name);
      if ((browser || target === "fetch") && (isBuiltin(name) || /^(?:node:|bun:)/.test(name))) throw new Error("Platform import in portable bundle: " + name);
      if (browser && /^(?:cache|framework|server)(?:\/|$)/.test(subpath)) throw new Error("Server import in browser bundle: " + name);
      if (!browser && /^client(?:\/|$)/.test(subpath)) throw new Error("Browser entry in server bundle: " + file);
    }
  }
  if (runtimes.size > 1) throw new Error("Multiple Preact runtimes: " + [...runtimes].join(", "));
}

const assetPath = (path: string) => "/assets/" + path.replace(/^\.\//, "");

// An independent entry can lazy-load a view without pulling shared chunks into another page.
function bundleGroups(entries: [string, string][], split: BundleOptions["splitting"] = true) {
  if (typeof split === "boolean") return [{ group: entries, splitting: split }];
  const groups = typeof split[0] === "string" ? [split as readonly string[]] : (split as readonly (readonly string[])[]);
  const remaining = new Map(entries);
  const bundles = groups.map((names) => {
    const group = names.map((name): [string, string] => {
      const source = remaining.get(name);
      if (!source) throw new Error("Unknown split entry " + name + " or entry listed twice");
      remaining.delete(name);
      return [name, source];
    });
    return { group, splitting: true };
  });
  return [...bundles, { group: [...remaining], splitting: false }];
}

export async function browserBundle(options: BundleOptions, features: string[] = []) {
  const entries = Object.entries(options.entries ?? {});
  const assets: Record<string, string> = Object.create(null);
  const files = new Map<string, Bun.BuildArtifact>();
  const report: Asset[] = [];
  if (options.publicPaths?.some((path) => !/^\/[a-zA-Z0-9_-]+\//.test(path))) throw new Error("Use root-relative public directories");
  for (const { group, splitting } of bundleGroups(entries, options.splitting)) {
    if (!group.length) continue;
    const result = await Bun.build({
      target: "browser",
      features,
      external: [...(options.publicPaths ?? [])],
      format: "esm",
      splitting,
      env: "disable",
      metafile: true,
      minify: options.minify ?? true,
      sourcemap: options.sourcemap ? "external" : "none",
      naming: "[name]-[hash].[ext]",
      entrypoints: [...new Set(group.map(([, path]) => resolve(path)))],
    });
    const meta = result.metafile!;
    checkInputs(meta, "browser");
    for (const file of result.outputs) {
      const path = assetPath(file.path);
      const previous = files.get(path);
      // Independent groups can emit the same hashed chunk. Reuse it only when the content matches.
      if (previous && (previous.size !== file.size || !Buffer.from(await previous.arrayBuffer()).equals(new Uint8Array(await file.arrayBuffer()))))
        throw new Error("Duplicate browser asset " + path);
      if (!previous) files.set(path, file);
      if (file.kind === "sourcemap") continue;
      const output = meta.outputs[file.path]!;
      const imports = output.imports.map((item) => assetPath(item.path));
      if (output.cssBundle) imports.push(assetPath(output.cssBundle));
      if (!previous) report.push({ path, imports, bytes: file.size, gzip: Bun.gzipSync(new Uint8Array(await file.arrayBuffer())).length });
      if (!output.entryPoint) continue;
      for (const [key, source] of group) {
        if (resolve(source) !== resolve(output.entryPoint) || source.endsWith(".css") !== path.endsWith(".css")) continue;
        if (!/^[A-Za-z][\w-]*$/.test(key)) throw new Error("Invalid asset name " + key);
        assets[key] = path;
        if (output.cssBundle) assets[key + ".css"] = assetPath(output.cssBundle);
      }
    }
    for (const [key, source] of group) if (!assets[key]) throw new Error("Missing entry " + source);
  }
  return { assets, files, report };
}

export async function serverBundle(options: BundleOptions, assets: Record<string, string>, features: string[]) {
  const entry = "./preact-fetch-entry.ts";
  const source = `import app from ${JSON.stringify(resolve(options.entry))};
export default typeof app === "function" ? app(${JSON.stringify(assets)}) : app;`;
  const target = options.target ?? "fetch";
  const result = await Bun.build({
    entrypoints: [entry],
    features,
    files: { [entry]: source },
    naming: "index.[ext]",
    metafile: true,
    env: "disable",
    target: target === "fetch" ? "browser" : target,
    format: "esm",
    minify: options.minify ?? true,
    sourcemap: options.sourcemap ? "external" : "none",
  });
  checkInputs(result.metafile!, target);
  const script = result.outputs.find((file) => file.kind === "entry-point");
  if (!script || result.outputs.some((file) => file !== script && file.kind !== "sourcemap")) throw new Error("The handler must build as one Fetch module");
  return { script, map: script.sourcemap };
}
