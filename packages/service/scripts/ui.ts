import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const remote = "https://preact.0xjimmy.xyz/r";
const validName = /^[a-z0-9-]+$/;

async function readRegistry(base: string, name: string) {
  const file = name + ".json";
  if (!/^https?:\/\//i.test(base)) {
    const path = join(base, file);
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
  }
  try {
    const response = await fetch(base.replace(/\/+$/, "") + "/" + file);
    if (response.status === 404) return;
    if (!response.ok) throw new Error("HTTP " + response.status);
    return await response.json();
  } catch (error) {
    throw new Error(`Cannot read ${base}/${file}. Use --registry <url-or-dir> to select another registry. ${error}`, { cause: error });
  }
}

function validatePath(path: string) {
  if (/[\\:\0]/.test(path) || path.split("/").some((part) => !part || part === "." || part === "..")) throw new Error("Invalid path: " + path);
}

function missingPackages(required: Set<string>) {
  const manifest = existsSync("package.json") ? JSON.parse(readFileSync("package.json", "utf8")) : {};
  const installed = { ...manifest.dependencies, ...manifest.devDependencies, ...manifest.peerDependencies };
  return [...required].filter((name) => !Object.hasOwn(installed, name)).sort();
}

async function main() {
  const {
    values,
    positionals: [command, ...names],
  } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: { registry: { type: "string" }, dir: { type: "string", default: "src" }, force: { type: "boolean" }, install: { type: "boolean" }, "dry-run": { type: "boolean" } },
  });
  if (command === "list" ? names.length : command !== "add" || !names.length)
    throw new Error("Usage: bun scripts/ui.ts list | add <name...> [--registry <url-or-dir>] [--dir <src-dir>] [--force] [--install] [--dry-run]");
  for (const name of names) if (!validName.test(name) || name === "index") throw new Error("Invalid component: " + name);
  const dir = values.dir;
  validatePath(dir);
  const base =
    values.registry ||
    process.env["PREACT_REGISTRY_URL"] ||
    [join(import.meta.dir, "r"), resolve(import.meta.dir, "../packages/docs/public/r"), resolve("packages/docs/public/r")].find((path) => existsSync(path)) ||
    remote;
  const index = await readRegistry(base, "index");
  if (command === "list") {
    if (!index) throw new Error("Registry index unavailable. Use --registry <url-or-dir>.");
    console.log(Object.keys(index).sort().join("\n"));
    return;
  }
  const files = new Map<string, string>();
  const required = new Set<string>();
  for (const name of new Set(names)) {
    if (index && !Object.hasOwn(index, name)) throw new Error("Unknown component: " + name);
    const sources = await readRegistry(base, name);
    if (!sources || typeof sources !== "object" || Array.isArray(sources) || !Object.keys(sources).length) throw new Error("Unknown or empty component: " + name);
    for (const [path, text] of Object.entries(sources)) {
      validatePath(path);
      if (typeof text !== "string" || (files.has(path) && files.get(path) !== text)) throw new Error("Invalid or conflicting source: " + path);
      files.set(path, text);
    }
    for (const pkg of index?.[name]?.dependencies ?? []) {
      if (typeof pkg !== "string" || !/^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i.test(pkg)) throw new Error("Invalid dependency");
      required.add(pkg);
    }
  }
  // Check every ancestor, including the output directory, before creating any files.
  const targets = new Set([...files.keys()].map((path) => join(dir, path)));
  const plan = Array.from(files, ([path, text]) => {
    const target = join(dir, path);
    for (let parent = dirname(target); parent !== "."; parent = dirname(parent)) {
      const stat = lstatSync(parent, { throwIfNoEntry: false });
      if (targets.has(parent) || (stat && !stat.isDirectory())) throw new Error("Unsafe directory: " + parent);
    }
    const stat = lstatSync(target, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new Error("Unsafe file: " + target);
    return { target, text, exists: !!stat };
  });
  const missing = missingPackages(required);
  for (const { target, text, exists } of plan) {
    if (exists && !values.force) console.log("Kept", target);
    else if (values["dry-run"]) console.log(exists ? "Would replace" : "Would add", target);
    else {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, text, { flag: exists ? "w" : "wx" });
      console.log(exists ? "Replaced" : "Added", target);
    }
  }
  if (missing.length) {
    console.log("bun add " + missing.join(" "));
    if (values.install && !values["dry-run"]) {
      const result = Bun.spawnSync(["bun", "add", ...missing], { stdout: "inherit", stderr: "inherit" });
      if (!result.success) throw new Error("Could not install dependencies.");
    }
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
