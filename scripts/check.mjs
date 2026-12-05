import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const rootDir = resolve(import.meta.dirname, "..");

function run(cmd, args, cwd = rootDir) {
  execFileSync(cmd, args, { cwd, stdio: "inherit" });
}

// 1. Run all pnpm workspace package checks (typecheck, unit tests, offline policy/vector validation).
run("pnpm", ["-r", "check"]);

// 2. Require SST platform declarations and typecheck sst.config.ts (never silently skip).
const sstDts = resolve(rootDir, ".sst/platform/config.d.ts");
if (!existsSync(sstDts)) {
  console.error(
    "ERROR: Missing .sst/platform/config.d.ts. Run 'pnpm sst:install' first so sst.config.ts is typechecked.",
  );
  process.exit(1);
}
run("pnpm", ["typecheck:sst"]);

// 3. Require Go tests for packages/tee unless explicitly opted out during Stage 0 JS-only setup.
const goProbe = spawnSync("go", ["version"], { encoding: "utf8" });
if (goProbe.status === 0) {
  console.log(`==> Running Go tests (${goProbe.stdout.trim()})...`);
  run("go", ["test", "-count=1", "./..."], resolve(rootDir, "packages/tee"));
} else if (process.env["NANOFETCH_ALLOW_NO_GO"] === "1") {
  console.warn(
    "WARNING: Go toolchain not found on PATH; skipping packages/tee Go tests because NANOFETCH_ALLOW_NO_GO=1 is set.",
  );
} else {
  console.error(
    "ERROR: Go toolchain not found on PATH. Install Go 1.26+ for full workspace checks " +
      "(or run 'pnpm check:js' / set NANOFETCH_ALLOW_NO_GO=1 for Stage 0 JS/TS+SST checks only).",
  );
  process.exit(1);
}
