#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { gatewayConfig, loadConfig } from "./nf/config.ts";
import { printJson } from "./nf/exec.ts";
import { handleFleetCommand } from "./nf/fleet.ts";
import { handleCostCommand } from "./nf/cost.ts";
import { handleD1Command, handleFeedsCommand, handleKeysCommand } from "./nf/d1.ts";
import { handleDeployCommand } from "./nf/deploy.ts";
import { handleDestroyCommand } from "./nf/destroy.ts";
import { handleDoctorCommand } from "./nf/doctor.ts";
import { handleProofCommand } from "./nf/proof.ts";
import { handleSecretsCommand } from "./nf/secrets.ts";

function printHelp(): void {
  console.log(`NanoFetch operations

pnpm nf <command> [subcommand] [options]

  config                Check the configuration and show public access terms and tracked policies.
  d1                    Apply migrations or reset local storage.
  keys                  Create, list or revoke API keys.
  feeds                 List tracked policies, or pause or resume collection.
  sandbox --smoke-test  Build and check the local Worker.
  doctor                Check tools, configuration, credentials, quotas and proof files.
  fleet                 Inspect, start or stop a V1 stage.
  cost                  Estimate hourly and monthly costs.
  proof                 Create a manifest or fetch and verify a pinned release.
  secrets               Check, create or rotate stage secrets.
  deploy                Deploy a prover or the hosted service.
  destroy               Remove a stage and check for remaining resources.

Use --local or --stage <stage> with d1, keys and feeds.
Run 'pnpm nf <command> --help' for details.

Local development

  pnpm dev               Start Bun and the local Wrangler gateway.
  pnpm dev:prod          Start Bun with the production API.
  pnpm dev:service       Start Bun with an existing gateway on port 8787.
  pnpm dev:service:prod  Start Bun with the production API.
  Set NANOFETCH_API_ORIGIN to use a different gateway.`);
}

function showConfig(args: string[]) {
  const { values } = parseArgs({
    args, options: {
      help: { type: "boolean", short: "h" }, config: { type: "string" }, json: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log("pnpm nf config [--config <path>] [--json]");
    return;
  }
  const { deployment, access, tracked } = gatewayConfig(loadConfig(values.config).config);
  printJson({ deployment, access, tracked });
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
    case "config":
      showConfig(rest);
      break;
    case "feeds":
      code = handleFeedsCommand(rest);
      break;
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
    case "fleet":
      code = await handleFleetCommand(rest);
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
      code = handleD1Command(rest);
      break;
    case "keys":
      code = handleKeysCommand(rest);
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
