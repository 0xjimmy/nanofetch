#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { handleCostCommand } from "./nf/cost.ts";
import { handleD1Command, handleKeysCommand } from "./nf/d1.ts";
import { handleDeployCommand } from "./nf/deploy.ts";
import { handleDestroyCommand } from "./nf/destroy.ts";
import { handleDoctorCommand } from "./nf/doctor.ts";
import { handleProofCommand } from "./nf/proof.ts";
import { handleSecretsCommand } from "./nf/secrets.ts";

function printHelp(): void {
  console.log(`NanoFetch Operations CLI (pnpm nf)

Usage: pnpm nf <command> [subcommand] [options]

Commands:
  sandbox --smoke-test  Build and check the local Worker
  doctor         Preflight checks (tools, config, AWS CLI & Wrangler auth, quotas, proof release)
  cost           Deterministic monthly/hourly cost estimator across deployment tiers
  proof          Create a manifest or fetch and verify the pinned release
  secrets        Manage SST secrets for a stage (status, ensure, rotate; never prints values)
  deploy         Deploy prover-only (AWS) or hosted (AWS + Cloudflare) stage end-to-end
  d1 migrate     Apply Cloudflare D1 SQL migrations idempotently to a stage
  keys           Create, list, or revoke hashed API keys in remote Cloudflare D1
  destroy        Remove a stage and verify zero AWS/Cloudflare orphans

Local development:
  pnpm dev               Start the service and the EC2 stub
  pnpm dev:prod          Start the service with the remote API
  pnpm dev:service       Start only the service with mock data
  pnpm dev:service:prod  Start only the service with the remote API
  pnpm dev:ec2           Start only the EC2 stub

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
      if (rest.length !== 1 || rest[0] !== "--smoke-test") {
        console.error("Usage: pnpm nf sandbox --smoke-test");
        code = rest[0] === "--help" ? 0 : 1;
        break;
      }
      execFileSync("pnpm", ["build"], { stdio: "inherit" });
      await import("./smoke.ts");
      break;
    case "doctor":
      code = await handleDoctorCommand(rest);
      break;
    case "cost":
      code = await handleCostCommand(rest);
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
