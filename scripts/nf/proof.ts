import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadConfig, type NanoFetchConfig } from "./config.ts";
import { commandExists, findRepoRoot, flagBool, flagString, parseArgs, printJson, runCapture, runStreaming } from "./exec.ts";

const REQUIRED_RELEASE_FILES = [
  "nitro_observation.json",
  "nitro_observation.vk",
  "nitro_chain.json",
  "nitro_chain.vk",
  "ObservationVerifier.sol",
  "ChainVerifier.sol",
  "bb",
  "noir-execute",
  "nitro-proof",
  "profile.json",
  "SHA256SUMS",
] as const;

export interface ProofVerifyResult {
  ok: boolean;
  dir: string;
  observationVkSha256?: string;
  chainVkSha256?: string;
  errors: string[];
}

export function verifyProofReleaseDir(
  dir: string,
  expectedPins?: { observationVkSha256: string; chainVkSha256: string },
): ProofVerifyResult {
  const errors: string[] = [];
  if (!existsSync(dir)) {
    return { ok: false, dir, errors: [`Proof release directory does not exist: ${dir}`] };
  }

  for (const file of REQUIRED_RELEASE_FILES) {
    if (!existsSync(join(dir, file))) {
      errors.push(`Missing required proof release file: ${file}`);
    }
  }
  if (errors.length > 0) {
    return { ok: false, dir, errors };
  }

  // Verify SHA256SUMS entries in pure Node (works identically on Linux/macOS)
  const sumsText = readFileSync(join(dir, "SHA256SUMS"), "utf8");
  const lines = sumsText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) {
    errors.push("SHA256SUMS is empty");
  }
  for (const line of lines) {
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(line);
    if (!match) {
      errors.push(`Malformed SHA256SUMS line: ${line}`);
      continue;
    }
    const expected = match[1]!;
    const rel = match[2]!.trim();
    const target = join(dir, rel);
    if (!existsSync(target)) {
      errors.push(`SHA256SUMS references missing file: ${rel}`);
      continue;
    }
    const actual = createHash("sha256").update(readFileSync(target)).digest("hex");
    if (actual !== expected) {
      errors.push(`SHA256SUMS mismatch for ${rel}: expected ${expected}, got ${actual}`);
    }
  }

  const observationVkSha256 = createHash("sha256").update(readFileSync(join(dir, "nitro_observation.vk"))).digest("hex");
  const chainVkSha256 = createHash("sha256").update(readFileSync(join(dir, "nitro_chain.vk"))).digest("hex");

  if (expectedPins) {
    if (observationVkSha256 !== expectedPins.observationVkSha256) {
      errors.push(
        `nitro_observation.vk sha256 (${observationVkSha256}) does not match pinned ${expectedPins.observationVkSha256}`,
      );
    }
    if (chainVkSha256 !== expectedPins.chainVkSha256) {
      errors.push(`nitro_chain.vk sha256 (${chainVkSha256}) does not match pinned ${expectedPins.chainVkSha256}`);
    }
  }

  return { ok: errors.length === 0, dir, observationVkSha256, chainVkSha256, errors };
}

export async function fetchOrLocateProofRelease(
  cfg: NanoFetchConfig,
  options: { overrideDir?: string; silent?: boolean } = {},
): Promise<ProofVerifyResult & { source: "override" | "local" | "prebuilt" | "none" }> {
  const rootDir = findRepoRoot();
  const pins = {
    observationVkSha256: cfg.trust.proofRelease.observationVkSha256,
    chainVkSha256: cfg.trust.proofRelease.chainVkSha256,
  };

  // 1. Explicit override (flag or NANOFETCH_PROOF_RELEASE env)
  const explicit = options.overrideDir ?? process.env["NANOFETCH_PROOF_RELEASE"]?.trim();
  if (explicit) {
    const abs = resolve(rootDir, explicit);
    const verified = verifyProofReleaseDir(abs, pins);
    return { ...verified, source: "override" };
  }

  // 2. Local directory (e.g., packages/circuits/target/release)
  const localDir = resolve(rootDir, cfg.trust.proofRelease.localDir || "packages/circuits/target/release");
  if (cfg.trust.proofRelease.source !== "prebuilt" && existsSync(localDir)) {
    const verified = verifyProofReleaseDir(localDir, pins);
    if (verified.ok) {
      return { ...verified, source: "local" };
    }
    if (cfg.trust.proofRelease.source === "local") {
      return { ...verified, source: "local" };
    }
  }

  // 3. Cached prebuilt directory under .tmp/proof-release/<version>
  const version = cfg.trust.proofRelease.version || "pinned";
  const cacheDir = resolve(rootDir, ".tmp/proof-release", version, cfg.trust.proofRelease.sha256 || "local");
  if (existsSync(cacheDir)) {
    const cached = verifyProofReleaseDir(cacheDir, pins);
    if (cached.ok) {
      return { ...cached, source: "prebuilt" };
    }
  }

  // 4. Download prebuilt tarball if URL configured
  const url = cfg.trust.proofRelease.url?.trim();
  if (url && cfg.trust.proofRelease.source !== "local" && cfg.trust.proofRelease.source !== "build") {
    if (!options.silent) console.log(`Downloading proof release from ${url}...`);
    const res = await fetch(url);
    if (!res.ok) {
      return {
        ok: false,
        dir: cacheDir,
        source: "prebuilt",
        errors: [`Failed to download proof release (${res.status} ${res.statusText}): ${url}`],
      };
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    const archiveSha = createHash("sha256").update(bytes).digest("hex");
    if (cfg.trust.proofRelease.sha256 && archiveSha !== cfg.trust.proofRelease.sha256) {
      return {
        ok: false,
        dir: cacheDir,
        source: "prebuilt",
        errors: [
          `Downloaded proof release archive SHA-256 mismatch: expected ${cfg.trust.proofRelease.sha256}, got ${archiveSha}`,
        ],
      };
    }
    rmSync(cacheDir, { recursive: true, force: true });
    mkdirSync(cacheDir, { recursive: true });
    const tarballPath = resolve(rootDir, ".tmp/proof-release", `${version}.tar.gz`);
    writeFileSync(tarballPath, bytes);
    const untar = runCapture("tar", ["-xzf", tarballPath, "-C", cacheDir]);
    if (!untar.ok) {
      return {
        ok: false,
        dir: cacheDir,
        source: "prebuilt",
        errors: [`Failed to extract proof release tarball: ${untar.stderr}`],
      };
    }
    const verified = verifyProofReleaseDir(cacheDir, pins);
    return { ...verified, source: "prebuilt" };
  }

  return {
    ok: false,
    dir: localDir,
    source: "none",
    errors: [
      `No verified proof release found at ${localDir} and trust.proofRelease.url is unset.`,
      "Build locally with 'pnpm nf proof build' (or 'pnpm nf proof build --docker' on macOS/ARM64),",
      "or publish/set trust.proofRelease.url + sha256 in nanofetch.config.json.",
    ],
  };
}

export async function buildProofRelease(options: {
  useDocker?: boolean;
  outDir?: string;
  force?: boolean;
  silent?: boolean;
}): Promise<{ ok: boolean; dir: string; error?: string }> {
  const rootDir = findRepoRoot();
  const outDir = resolve(rootDir, options.outDir || "packages/circuits/target/release");
  if (existsSync(outDir)) {
    if (!options.force) {
      return {
        ok: false,
        dir: outDir,
        error: `Output directory already exists: ${outDir}. Pass --force to rebuild it.`,
      };
    }
    rmSync(outDir, { recursive: true, force: true });
  }

  if (options.useDocker) {
    if (!commandExists("docker")) {
      return { ok: false, dir: outDir, error: "Docker is required for 'pnpm nf proof build --docker'." };
    }
    const tag = "nanofetch-proof-builder:local";
    const buildRes = await runStreaming(
      "docker",
      [
        "build",
        "--platform",
        "linux/amd64",
        "-f",
        resolve(rootDir, "packages/circuits/Dockerfile.builder"),
        "-t",
        tag,
        rootDir,
      ],
      { cwd: rootDir, silent: options.silent },
    );
    if (!buildRes.ok) {
      return { ok: false, dir: outDir, error: `Docker builder failed: ${buildRes.stderr}` };
    }
    mkdirSync(outDir, { recursive: true });
    const createRes = runCapture("docker", ["create", tag]);
    if (!createRes.ok) {
      return { ok: false, dir: outDir, error: `docker create failed: ${createRes.stderr}` };
    }
    const containerId = createRes.stdout.trim();
    try {
      const cpRes = runCapture("docker", ["cp", `${containerId}:/release/.`, outDir]);
      if (!cpRes.ok) {
        return { ok: false, dir: outDir, error: `docker cp failed: ${cpRes.stderr}` };
      }
    } finally {
      runCapture("docker", ["rm", "-f", containerId]);
    }
    return { ok: true, dir: outDir };
  }

  const res = await runStreaming(
    "bash",
    [resolve(rootDir, "packages/circuits/prepare.sh"), outDir],
    { cwd: rootDir, silent: options.silent },
  );
  if (!res.ok) {
    return { ok: false, dir: outDir, error: res.stderr.trim() || "prepare.sh failed" };
  }
  return { ok: true, dir: outDir };
}

export async function handleProofCommand(argv: readonly string[]): Promise<number> {
  const { positionals, flags } = parseArgs(argv);
  const sub = positionals[0];
  const asJson = flagBool(flags, "json");

  if (flagBool(flags, "help") || !sub || (sub !== "fetch" && sub !== "build" && sub !== "verify")) {
    console.log(`Usage: pnpm nf proof <fetch|build|verify> [options]

Subcommands:
  fetch     Locate local proof release or download & verify pinned release tarball
  build     Build pinned Noir 1.0.0 + Barretenberg 6.0.0 proof release (--docker for cross-platform x86_64)
  verify    Verify SHA256SUMS and VK SHA-256 pins of a proof release directory

Options:
  --dir <path>      Proof release directory override
  --docker          Use packages/circuits/Dockerfile.builder (linux/amd64) for 'build'
  --force           Overwrite existing release directory during 'build'
  --config <path>   Alternate nanofetch.config.json path
  --json            Emit machine-readable JSON output`);
    return flagBool(flags, "help") ? 0 : 1;
  }

  const { config } = loadConfig(flagString(flags, "config"));

  if (sub === "fetch" || sub === "verify") {
    const result = await fetchOrLocateProofRelease(config, {
      overrideDir: flagString(flags, "dir"),
      silent: asJson,
    });
    if (asJson) {
      printJson(result);
    } else if (result.ok) {
      console.log(`Proof release ready (${result.source}): ${result.dir}`);
      console.log(`  observation VK: ${result.observationVkSha256}`);
      console.log(`  chain VK:       ${result.chainVkSha256}`);
    } else {
      console.error(`Proof release ${sub} failed:\n- ${result.errors.join("\n- ")}`);
    }
    return result.ok ? 0 : 1;
  }

  const built = await buildProofRelease({
    useDocker: flagBool(flags, "docker"),
    outDir: flagString(flags, "dir") ?? config.trust.proofRelease.localDir,
    force: flagBool(flags, "force"),
    silent: asJson,
  });
  if (!built.ok) {
    if (asJson) printJson(built);
    else console.error(built.error);
    return 1;
  }
  const verified = verifyProofReleaseDir(built.dir, {
    observationVkSha256: config.trust.proofRelease.observationVkSha256,
    chainVkSha256: config.trust.proofRelease.chainVkSha256,
  });
  if (asJson) {
    printJson({ ...built, verified });
  } else {
    console.log(`Built proof release at ${built.dir}`);
    if (!verified.ok) {
      console.error(`Warning: built VKs differ from nanofetch.config.json pins:\n- ${verified.errors.join("\n- ")}`);
      console.error("If you intentionally changed circuits, run: pnpm nf variant sync --proof-release " + built.dir + " --update-vk-pins");
    }
  }
  return verified.ok ? 0 : 1;
}
