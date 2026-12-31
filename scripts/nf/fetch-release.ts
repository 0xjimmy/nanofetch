import { spawnSync } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { createWriteStream, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { loadConfig } from "./config.ts";
import { findRepoRoot } from "./exec.ts";
import { fileDigest } from "./release.ts";

function destination(root: string, directory: string) {
  const target = resolve(root, directory);
  const path = relative(root, target);
  if (!path || directory.split(sep).includes("..") || path === ".." || path.startsWith(".." + sep)) {
    throw new Error("The release directory must be inside the repository.");
  }
  let current = root;
  for (const part of path.split(sep)) {
    current = join(current, part);
    const info = lstatSync(current, { throwIfNoEntry: false });
    if (info && !info.isDirectory()) throw new Error("Release paths cannot contain links or files.");
    if (current !== target && !info) mkdirSync(current);
    if (current === target && info && readdirSync(current).length) {
      throw new Error("The release directory must be empty.");
    }
  }
  return target;
}

async function download(uri: string, archive: string, env: NodeJS.ProcessEnv) {
  const url = URL.parse(uri);
  if (!url?.hostname || url.username || url.password || !/^(https|s3):\/\//.test(uri)) {
    throw new Error("RELEASE_BUNDLE_URI must use https:// or s3://.");
  }
  // Neither the AWS CLI diagnostics nor a fetch error may expose a signed URL.
  try {
    if (url.protocol === "s3:") {
      const result = spawnSync("aws", ["s3", "cp", "--only-show-errors", uri, archive], { env, stdio: "ignore" });
      if (result.status !== 0) throw new Error();
    } else {
      const response = await fetch(url, { redirect: "error" });
      if (!response.ok || !response.body) throw new Error();
      await pipeline(response.body, createWriteStream(archive, { flags: "wx" }));
    }
  } catch {
    throw new Error("Could not download the release bundle.");
  }
}

function extract(archive: string, output: string) {
  // GNU tar must show absolute names unchanged and escape embedded newlines.
  const options = { encoding: "utf8", env: { PATH: process.env.PATH, LC_ALL: "C" } } as const;
  const listing = spawnSync("tar", [
    "-tzvf", archive, "--numeric-owner", "--absolute-names", "--quoting-style=escape",
  ], options);
  if (listing.status !== 0) throw new Error("Cannot read the release archive.");
  const files = new Map<string, string>();
  for (const line of listing.stdout.trimEnd().split("\n")) {
    // The release is flat. Ignore only the root directory from 'tar -C dir .'.
    const entry = /^([d-])\S+ +\d+\/\d+ +\d+ \S+ \S+ (.+)$/.exec(line);
    if (entry?.[1] === "d" && entry[2] === "./") continue;
    const name = entry?.[2].replace(/^\.\//, "");
    if (!entry || entry[1] !== "-" || !name || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name) || files.has(name)) {
      throw new Error("Unsafe or duplicate release archive entry.");
    }
    files.set(name, entry[2]);
  }
  if (!files.size) throw new Error("Empty release archive.");
  mkdirSync(output);
  const result = spawnSync("tar", [
    "-xzf", archive, "-C", output, "--no-same-owner", "--no-same-permissions", "--keep-old-files",
    "--no-recursion", "--", ...files.values(),
  ], options);
  if (result.status !== 0) throw new Error("Cannot extract the release archive.");
}

export async function fetchRelease(directory: string | undefined, root = findRepoRoot(), env = process.env) {
  if (directory === undefined) return;
  const uri = env.RELEASE_BUNDLE_URI?.trim();
  if (!uri) throw new Error("Set RELEASE_BUNDLE_URI for this deployment.");
  const pin = env.RELEASE_BUNDLE_SHA256;
  if (!pin || !/^(?:0x)?[a-f0-9]{64}$/.test(pin)) {
    throw new Error("Set RELEASE_BUNDLE_SHA256 to a lowercase SHA-256 digest.");
  }
  const target = destination(root, directory);
  const temp = mkdtempSync(join(dirname(target), ".nf-release-"));
  try {
    const archive = join(temp, "bundle.tar.gz");
    await download(uri, archive, env);
    if (!timingSafeEqual(Buffer.from(await fileDigest(archive), "hex"), Buffer.from(pin.slice(-64), "hex"))) {
      throw new Error("Release bundle SHA-256 mismatch.");
    }
    const output = join(temp, "release");
    extract(archive, output);
    renameSync(output, target);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (import.meta.main) await fetchRelease(loadConfig().config.deployment?.verifier.directory);
