#!/usr/bin/env node
import { handleCostCommand } from "./nf/cost.ts";
import { handleD1Command, handleKeysCommand } from "./nf/d1.ts";
import { handleDeployCommand } from "./nf/deploy.ts";
import { handleDestroyCommand } from "./nf/destroy.ts";
import { handleDevCommand } from "./nf/dev.ts";
import { handleDoctorCommand } from "./nf/doctor.ts";
import { handleProofCommand } from "./nf/proof.ts";
import { handleSandboxCommand } from "./nf/sandbox.ts";
import { handleSecretsCommand } from "./nf/secrets.ts";
import { handleVariantCommand } from "./nf/variant-sync.ts";
import { handleVerifyDeployCommand } from "./nf/verify-deploy.ts";

function printHelp(): void {
  console.log(`NanoFetch Self-Hosting & Variant CLI (pnpm nf)

Usage: pnpm nf <command> [subcommand] [options]

Commands:
  sandbox        Run zero-cloud local sandbox (web app + Admin Panel + simulated proofs)
  dev            Run local gateway + Vite UI against a deployed AWS Nitro stage (auto-wakes EC2)
  doctor         Preflight checks (tools, config/VK sync, AWS CLI & Wrangler auth, quotas, proof release)
  cost           Deterministic monthly/hourly cost estimator across deployment tiers
  variant sync   Validate nanofetch.config.json, feeds, CA bundle, catalog, variant config & browser VK pins
  proof          Create a manifest or fetch and verify the pinned release
  secrets        Manage SST secrets for a stage (status, ensure, rotate; never prints values)
  deploy         Deploy prover-only (AWS) or hosted (AWS + Cloudflare) stage end-to-end
  verify-deploy  Verify live endpoints, PCR0-2 / VK pins, and optional cold+warm ZK / fleet probes
  d1 migrate     Apply Cloudflare D1 SQL migrations idempotently to a stage
  keys           Create, list, or revoke hashed API keys in remote Cloudflare D1
  destroy        Remove a stage and verify zero AWS/Cloudflare orphans

Run 'pnpm nf <command> --help' for command-specific options.`);
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    printHelp();
    process.exitCode = 0;
    return;
  }

  let code = 0;
  switch (cmd) {
    case "sandbox":
      code = await handleSandboxCommand(rest);
      break;
    case "dev":
      code = await handleDevCommand(rest);
      break;
    case "doctor":
      code = await handleDoctorCommand(rest);
      break;
    case "cost":
      code = await handleCostCommand(rest);
      break;
    case "variant":
      code = await handleVariantCommand(rest);
      break;
    case "proof":
      code = await handleProofCommand(rest);
      break;
    case "secrets":
      code = await handleSecretsCommand(rest);
      break;
    case "deploy":
      code = await handleDeployCommand(rest);
      break;
    case "verify-deploy":
      code = await handleVerifyDeployCommand(rest);
      break;
    case "d1":
      code = await handleD1Command(rest);
      break;
    case "keys":
      code = await handleKeysCommand(rest);
      break;
    case "destroy":
      code = await handleDestroyCommand(rest);
      break;
    default:
      console.error(`Unknown command '${cmd}'. Run 'pnpm nf --help'.`);
      code = 1;
      break;
  }
  process.exitCode = code;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
