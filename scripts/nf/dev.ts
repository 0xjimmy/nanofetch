import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { httpFleetControl } from "../../packages/service/src/fleet/control.ts";
import { requireProviderAuth } from "./auth.ts";
import { isValidStageName, loadConfig } from "./config.ts";
import { findRepoRoot, flagBool, flagString, parseArgs, printJson, withLocalBinPath } from "./exec.ts";
import { buildSstEnv, readStageSecretsMap } from "./secrets.ts";
import { resolveStageManifest } from "./state.ts";

export async function handleDevCommand(argv: readonly string[]): Promise<number> {
  const { flags } = parseArgs(argv);
  const asJson = flagBool(flags, "json");

  if (flagBool(flags, "help")) {
    console.log(`Usage: pnpm nf dev [--stage <stage>] [options]

Runs the local Node gateway and Vite dev server wired directly to a deployed AWS Nitro stage
(for example, --stage production). Secrets are loaded from SST in memory and never written to disk.
When NitroFleetControl is configured on the stage, stopped EC2 hosts wake automatically on demand.

Options:
  --stage <stage>         Deployed SST stage to target (default: production)
  --port <n>              Local API server port (default: 8787)
  --ui-port <n>           Local Vite dev UI port (default: 5173)
  --host <addr>           Host interface for Vite dev UI (default: localhost; use 0.0.0.0 for LAN)
  --no-ui                 Run only the local gateway API server without Vite UI
  --wake                  Pre-wake the target AWS Nitro EC2 host before starting
  --stop-on-exit          Stop the target AWS Nitro EC2 host when the dev server exits
  --admin-email <email>   Allowlisted local admin email (default: admin@nanofetch.local)
  --config <path>         Alternate nanofetch.config.json path
  --dry-run               Resolve stage endpoints and verify secret presence without starting servers
  --json                  Emit machine-readable JSON output (with --dry-run)`);
    return 0;
  }

  const stage = flagString(flags, "stage") ?? "production";
  if (!isValidStageName(stage)) {
    console.error("Provide a valid --stage <name> (lowercase letters, digits, hyphens, max 32 chars).");
    return 1;
  }

  const { config } = loadConfig(flagString(flags, "config"));
  const auth = requireProviderAuth("prover-only", { awsRegion: config.aws.region });
  if (!auth.ok) {
    if (asJson) {
      printJson({ ok: false, phase: "auth", errors: auth.errors, remediation: auth.remediation });
    } else {
      console.error(`AWS authentication required to connect local dev to stage '${stage}':\n- ${auth.errors.join("\n- ")}`);
      if (auth.remediation.length) console.error(`\nHow to authenticate:\n${auth.remediation.join("\n")}`);
    }
    return 2;
  }

  const sstEnv = buildSstEnv(config, "prover-only", auth.env);
  const manifest = resolveStageManifest(config, stage, sstEnv);
  if (!manifest?.proverProxyUrl) {
    const msg = `Could not resolve deployed AWS endpoints for stage '${stage}'. Ensure the stage is deployed and AWS credentials have access to its SST state.`;
    if (asJson) printJson({ ok: false, phase: "state", stage, error: msg });
    else console.error(msg);
    return 1;
  }

  let secrets: Map<string, string>;
  try {
    secrets = readStageSecretsMap(stage, sstEnv);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (asJson) printJson({ ok: false, phase: "secrets", stage, error: msg });
    else console.error(msg);
    return 1;
  }

  const proverToken = secrets.get("ProverToken") ?? "";
  const verifierToken = secrets.get("VerifierToken") ?? "";
  const fleetControlToken = secrets.get("FleetControlToken") ?? "";

  const missingSecrets = [
    ...(!proverToken ? ["ProverToken"] : []),
    ...(manifest.verifierUrl && !verifierToken ? ["VerifierToken"] : []),
  ];
  if (missingSecrets.length > 0) {
    const msg = `Missing required SST secrets for stage '${stage}': ${missingSecrets.join(", ")}.`;
    if (asJson) printJson({ ok: false, phase: "secrets", stage, error: msg });
    else console.error(msg);
    return 1;
  }

  const fleet = manifest.fleetControlUrl && fleetControlToken
    ? httpFleetControl({ url: manifest.fleetControlUrl, token: fleetControlToken })
    : undefined;

  if (flagBool(flags, "dry-run")) {
    const summary = {
      ok: true,
      dryRun: true,
      stage,
      region: manifest.region || config.aws.region,
      proverProxyUrl: manifest.proverProxyUrl,
      verifierUrl: manifest.verifierUrl ?? null,
      fleetControlUrl: manifest.fleetControlUrl ?? null,
      fleetAutoWake: Boolean(fleet),
      secretsPresent: {
        ProverToken: Boolean(proverToken),
        VerifierToken: Boolean(verifierToken),
        FleetControlToken: Boolean(fleetControlToken),
      },
    };
    if (asJson) printJson(summary);
    else {
      console.log(`Dry run ready for stage '${stage}' (${summary.region}):`);
      console.log(`  Prover Proxy:  ${summary.proverProxyUrl}`);
      if (summary.verifierUrl) console.log(`  Verifier URL:  ${summary.verifierUrl}`);
      if (summary.fleetControlUrl) console.log(`  Fleet Control: ${summary.fleetControlUrl} (auto-wake=${summary.fleetAutoWake})`);
    }
    return 0;
  }

  if (flagBool(flags, "wake") && fleet) {
    const current = await fleet.status();
    if (current === "stopped") {
      console.log(`Waking stopped AWS Nitro host for stage '${stage}'...`);
      await fleet.start();
    } else {
      console.log(`AWS Nitro host for stage '${stage}' is currently '${current}'.`);
    }
  }

  const root = findRepoRoot();
  const apiPort = flagString(flags, "port") ?? "8787";
  const uiPort = flagString(flags, "ui-port") ?? "5173";
  const uiHost = flagString(flags, "host") ?? "localhost";
  const noUi = flagBool(flags, "no-ui");
  const stopOnExit = flagBool(flags, "stop-on-exit");
  const adminEmail = flagString(flags, "admin-email") ?? process.env["ADMIN_EMAILS"] ?? "admin@nanofetch.local";
  const caHashes = Array.from(new Set([
    config.trust.ca.sha256,
    ...(config.trust.ca.additionalTrustedHashes ?? []),
  ])).join(",");

  const childEnv = withLocalBinPath({
    ...process.env,
    PORT: apiPort,
    ADMIN_EMAILS: adminEmail,
    NANOFETCH_DEV_LOCAL_AUTH: "1",
    AUTH_URL: noUi ? `http://localhost:${apiPort}` : `http://localhost:${uiPort}`,
    VITE_GATEWAY_TARGET: `http://127.0.0.1:${apiPort}`,
    NANOFETCH_PROVER_URL: manifest.proverProxyUrl,
    NANOFETCH_PROVER_TOKEN: proverToken,
    ...(manifest.verifierUrl ? { NANOFETCH_VERIFIER_URL: manifest.verifierUrl, NANOFETCH_VERIFIER_TOKEN: verifierToken } : {}),
    ...(manifest.fleetControlUrl && fleetControlToken
      ? { NANOFETCH_FLEET_CONTROL_URL: manifest.fleetControlUrl, NANOFETCH_FLEET_CONTROL_TOKEN: fleetControlToken }
      : {}),
    TRUSTED_CA_HASHES: caHashes,
    ...(config.gateway.contracts?.consumerAddress ? { CONSUMER_CONTRACT_ADDRESS: config.gateway.contracts.consumerAddress } : {}),
    ...(config.gateway.contracts?.chainId ? { CONSUMER_CHAIN_ID: String(config.gateway.contracts.chainId) } : {}),
  });

  const apiProc = spawn(process.execPath, [resolve(root, "packages/service/src/dev.ts")], {
    cwd: resolve(root, "packages/service"),
    env: childEnv,
    stdio: "inherit",
  });

  let uiProc: ReturnType<typeof spawn> | undefined;
  if (!noUi) {
    uiProc = spawn(
      "pnpm",
      ["--dir", resolve(root, "packages/service"), "exec", "vite", "--config", "web/vite.config.ts", "--port", uiPort, "--host", uiHost],
      { cwd: root, env: childEnv, stdio: "inherit" },
    );
  }

  console.log(`\nNanoFetch Local Dev starting against live AWS stage '${stage}'...`);
  console.log(`  API:          http://127.0.0.1:${apiPort}/v1/health`);
  if (!noUi) {
    console.log(`  Web App:      http://localhost:${uiPort}/`);
    console.log(`  Playground:   http://localhost:${uiPort}/playground`);
    console.log(`  Docs:         http://localhost:${uiPort}/docs`);
    console.log(`  Admin Panel:  http://localhost:${uiPort}/admin`);
  }
  console.log(`  AWS Prover:   ${manifest.proverProxyUrl}`);
  if (manifest.verifierUrl) console.log(`  AWS Verifier: ${manifest.verifierUrl}`);
  if (fleet) console.log(`  Fleet Control: auto-wake enabled${stopOnExit ? " (will stop EC2 on exit)" : ""}`);
  console.log(`  Admin Email:  ${adminEmail} (local magic links appear in terminal)\n`);

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    apiProc.kill("SIGTERM");
    uiProc?.kill("SIGTERM");
    if (stopOnExit && fleet) {
      try {
        console.log(`\nStopping AWS Nitro host for stage '${stage}'...`);
        await fleet.stop();
      } catch (err) {
        console.error(`Warning: failed to stop AWS Nitro host: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };
  process.on("SIGINT", () => { void shutdown(); });
  process.on("SIGTERM", () => { void shutdown(); });

  return await new Promise<number>((resolveCode) => {
    apiProc.on("exit", (code) => {
      uiProc?.kill("SIGTERM");
      resolveCode(code ?? 0);
    });
  });
}
