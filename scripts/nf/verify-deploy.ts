import { httpFleetControl } from "../../packages/service/src/fleet/control.ts";
import { verifiedObservation, qualifyHardware, wakeQualificationHost, stopQualificationHost } from "./qualification.ts";
import { HttpProverClient } from "../../packages/service/src/prover/client.ts";
import { httpProofs } from "../../packages/service/src/prover/zk.ts";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { requireProviderAuth } from "./auth.ts";
import { isValidStageName, loadConfig, type DeploymentTier, type NanoFetchConfig } from "./config.ts";
import { findRepoRoot, flagBool, flagString, parseArgs, printJson } from "./exec.ts";
import { loadManifest, type DeploymentManifest } from "./manifest.ts";
import { buildSstEnv, readStageSecretsMap } from "./secrets.ts";
import { resolveStageManifest } from "./state.ts";

export type VerifyMode = "service" | "health" | "full-zk" | "fleet";

export interface VerifyCheck {
  id: string;
  ok: boolean;
  detail: string;
}

export interface VerifyDeployResult {
  ok: boolean;
  stage: string;
  mode: VerifyMode;
  checks: VerifyCheck[];
  benchmark?: Awaited<ReturnType<typeof qualifyHardware>>;
}

async function fetchJsonWithRetry(
  url: string,
  init: RequestInit = {},
  attempts = 6,
  delayMs = 1500,
): Promise<{ status: number; json?: Record<string, unknown>; text: string }> {
  let lastText = "";
  let lastStatus = 0;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, init);
      lastStatus = res.status;
      lastText = await res.text();
      if (res.ok) {
        try {
          return { status: res.status, json: JSON.parse(lastText) as Record<string, unknown>, text: lastText };
        } catch {
          return { status: res.status, text: lastText };
        }
      }
    } catch (err) {
      lastText = err instanceof Error ? err.message : String(err);
    }
    if (i + 1 < attempts) await new Promise((r) => setTimeout(r, delayMs));
  }
  return { status: lastStatus, text: lastText };
}

export async function runVerifyDeploy(options: {
  cfg: NanoFetchConfig;
  manifest: DeploymentManifest;
  stage: string;
  tier: DeploymentTier;
  mode: VerifyMode;
  authEnv: NodeJS.ProcessEnv;
  benchmark?: boolean;
}): Promise<VerifyDeployResult> {
  const checks: VerifyCheck[] = [];
  const root = findRepoRoot();
  const sstEnv = buildSstEnv(options.cfg, options.tier, options.authEnv);
  const secrets = readStageSecretsMap(options.stage, sstEnv);
  const proverToken = secrets.get("ProverToken") ?? "";
  const verifierToken = secrets.get("VerifierToken") ?? "";
  const fleetToken = secrets.get("FleetControlToken") ?? "";

  const measurements = JSON.parse(readFileSync(resolve(root, options.cfg.trust.measurementsPath), "utf8")) as {
    Measurements?: { PCR0?: string; PCR1?: string; PCR2?: string };
  };
  const expectedPcrs = [
    measurements.Measurements?.PCR0 ?? "",
    measurements.Measurements?.PCR1 ?? "",
    measurements.Measurements?.PCR2 ?? "",
  ];

  let benchmark: VerifyDeployResult["benchmark"];
  const prover = new HttpProverClient({ baseUrl: options.manifest.proverProxyUrl, token: proverToken });
  const fleet =
    options.manifest.fleetControlUrl && fleetToken
      ? httpFleetControl({ url: options.manifest.fleetControlUrl, token: fleetToken })
      : undefined;
  const needsProverWake = options.mode === "full-zk" || options.mode === "fleet";
  let restoreStopped = false;
  try {
    if (needsProverWake && fleet) {
      const before = await fleet.status();
      restoreStopped = before === "stopped" || before === "stopping";
      if (before === "stopping") await stopQualificationHost(fleet);
      // A running EC2 instance can still be loading the proof worker.
      await wakeQualificationHost(fleet, prover);
    }
    // 1. Prover Proxy health (skipped in service-only mode because EC2 is stopped idle)
    if (options.mode !== "service" && options.manifest.proverProxyUrl) {
      const headers: Record<string, string> = proverToken ? { Authorization: `Bearer ${proverToken}` } : {};
      const health = await fetchJsonWithRetry(
        `${options.manifest.proverProxyUrl.replace(/\/$/, "")}/health`,
        { headers },
        4,
        1500,
      );
      const ok = health.status === 200 && health.json?.["ok"] === true && health.json?.["zkEnabled"] === true;
      checks.push({
        id: "prover-proxy:health",
        ok,
        detail: ok
          ? `Prover proxy healthy (zkEnabled=true, enclaveId=${String(health.json?.["enclaveId"] ?? "")})`
          : `Prover proxy health returned status ${health.status}: ${health.text.slice(0, 200)}`,
      });
    }

    // 2. Stateless Verifier Lambda health
    if (options.mode !== "service" && options.manifest.verifierUrl) {
      const headers: Record<string, string> = verifierToken ? { Authorization: `Bearer ${verifierToken}` } : {};
      const vHealth = await fetchJsonWithRetry(
        `${options.manifest.verifierUrl.replace(/\/$/, "")}/health`,
        { headers },
        4,
        1500,
      );
      const ok = vHealth.status === 200 && vHealth.json?.["ok"] === true;
      checks.push({
        id: "verifier-lambda:health",
        ok,
        detail: ok
          ? "The verifier is healthy."
          : `Verifier health returned status ${vHealth.status}: ${vHealth.text.slice(0, 200)}`,
      });
    }

    // 3. Hosted Gateway checks
    if (options.tier === "hosted" && options.manifest.appUrl) {
      const base = options.manifest.appUrl.replace(/\/$/, "");
      const gwHealth = await fetchJsonWithRetry(`${base}/v1/health`, {}, 6, 2000);
      const storage = gwHealth.json?.["storage"] as { d1Ready?: boolean; r2Ready?: boolean } | undefined;
      const gwOk = options.mode === "service"
        ? gwHealth.status === 200 &&
          gwHealth.json?.["service"] === "nanofetch-service" &&
          storage?.d1Ready === true &&
          storage?.r2Ready === true
        : gwHealth.status === 200 && gwHealth.json?.["ok"] === true;
      checks.push({
        id: "gateway:health",
        ok: gwOk,
        detail: gwOk
          ? options.mode === "service"
            ? `Gateway /v1/health reachable (d1Ready=true, r2Ready=true, fullOk=${String(gwHealth.json?.["ok"])}, url=${base})`
            : `Gateway /v1/health ok=true (url=${base})`
          : `Gateway /v1/health failed (${gwHealth.status}): ${gwHealth.text.slice(0, 200)}`,
      });

      // Verify PCR pins reported by Gateway match measurements.json
      const meas = gwHealth.json?.["measurements"] as Record<string, string> | undefined;
      const pcrMatch =
        meas?.["PCR0"] === expectedPcrs[0] &&
        meas?.["PCR1"] === expectedPcrs[1] &&
        meas?.["PCR2"] === expectedPcrs[2];
      checks.push({
        id: "gateway:pcr-pins",
        ok: pcrMatch,
        detail: pcrMatch
          ? `Gateway PCR0–2 match ${options.cfg.trust.measurementsPath}`
          : `Gateway PCR0–2 mismatch or absent in /v1/health`,
      });

      const policies = await fetchJsonWithRetry(`${base}/v1/policies`, {}, 4, 1000);
      const list = (policies.json?.["feeds"] as Array<{ name: string }> | undefined) ?? [];
      const hasDefault =
        !options.cfg.feeds.defaultFeed || list.some((p) => p.name === options.cfg.feeds.defaultFeed);
      checks.push({
        id: "gateway:policies",
        ok: policies.status === 200 && list.length > 0 && hasDefault,
        detail: `Gateway serves ${list.length} policy/policies (defaultFeed=${options.cfg.feeds.defaultFeed ?? "none"})`,
      });

      const authCfg = await fetchJsonWithRetry(`${base}/api/auth/config`, {}, 3, 1000);
      const providers = (authCfg.json?.["providers"] as string[] | undefined) ?? [];
      checks.push({
        id: "gateway:admin-auth",
        ok: authCfg.status === 200 && providers.includes("email") && providers.includes("passkey"),
        detail: `Admin Auth.js config reachable (enabled=${String(authCfg.json?.["enabled"])}, providers=${providers.join(",")})`,
      });

      if (options.mode === "service") {
        const home = await fetchJsonWithRetry(`${base}/`, {}, 3, 1000);
        const playground = await fetchJsonWithRetry(`${base}/playground`, {}, 3, 1000);
        const uiOk = home.status === 200 && playground.status === 200;
        checks.push({
          id: "gateway:web-routes",
          ok: uiOk,
          detail: uiOk
            ? "Web app routes (/, /playground) returned HTTP 200"
            : `Web app routes failed (/=${home.status}, /playground=${playground.status})`,
        });
      }
    }

    if (needsProverWake) {
      if (!options.manifest.verifierUrl) throw new Error("Missing verifier URL.");
      const proofs = httpProofs({ url: options.manifest.verifierUrl, token: verifierToken });
      const observe = verifiedObservation(options.cfg, prover, proofs);
      for (const run of ["first", "second"]) {
        const timing = await observe();
        checks.push({
          id: `zk:${run}-observe`,
          ok: true,
          detail: `Verified the observation. Fetch ${timing.enclaveMs} ms, proof ${timing.proofMs} ms.`,
        });
      }
      if (options.benchmark) {
        if (!fleet) throw new Error("Hardware qualification requires the fleet controller.");
        benchmark = await qualifyHardware(fleet, prover, observe);
        restoreStopped = false;
        checks.push({
          id: "hardware:warm-latency",
          ok: benchmark.proofMs.p95 <= 7000,
          detail: `100 sequential proofs, p95 ${benchmark.proofMs.p95} ms.`,
        });
      }
    }

    // 5. Optional fleet mode: verify NitroFleetControl status/stop endpoint responds
    if (options.mode === "fleet" && options.manifest.fleetControlUrl && fleetToken) {
      const statusRes = await fetchJsonWithRetry(
        options.manifest.fleetControlUrl,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${fleetToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ action: "status" }),
        },
        3,
        1000,
      );
      checks.push({
        id: "fleet:control-status",
        ok: statusRes.status === 200 && typeof statusRes.json?.["state"] === "string",
        detail: `NitroFleetControl /status returned state=${String(statusRes.json?.["state"] ?? statusRes.status)}`,
      });
    }
  } catch (error) {
    checks.push({
      id: "verification",
      ok: false,
      detail: error instanceof Error ? error.message : "Verification failed.",
    });
  } finally {
    if (restoreStopped && fleet) {
      try {
        await stopQualificationHost(fleet);
      } catch {
        checks.push({ id: "fleet:stop", ok: false, detail: "Cannot confirm that the host stopped." });
      }
    }
  }
  return {
    ok: checks.every((c) => c.ok),
    ...(benchmark ? { benchmark } : {}),
    stage: options.stage,
    mode: options.mode,
    checks,
  };
}

export async function handleVerifyDeployCommand(argv: readonly string[]): Promise<number> {
  const { flags } = parseArgs(argv);
  const asJson = flagBool(flags, "json");

  if (flagBool(flags, "help")) {
    console.log(`Usage: pnpm nf verify-deploy --stage <stage> [options]

Options:
  --stage <stage>                           SST stage name (required)
  --tier <prover-only|hosted>               Tier override (defaults to nanofetch.config.json)
  --mode <service|health|full-zk|fleet>     Verification depth (default: health)
  --benchmark                               On a temporary stage, measure five wakes and 100 proofs, then stop EC2
  --config <path>                           Alternate nanofetch.config.json path
  --json                                    Emit machine-readable JSON output`);
    return 0;
  }

  const stage = flagString(flags, "stage") ?? "";
  if (!stage || !isValidStageName(stage)) {
    console.error("Provide a valid --stage <name>.");
    return 1;
  }
  const mode = (flagString(flags, "mode") ?? "health") as VerifyMode;
  if (mode !== "service" && mode !== "health" && mode !== "full-zk" && mode !== "fleet") {
    console.error(`Invalid --mode '${mode}'. Expected service, health, full-zk, or fleet.`);
    return 1;
  }

  const benchmark = flagBool(flags, "benchmark");
  if (benchmark && (stage === "production" || mode !== "full-zk")) {
    console.error("Use --benchmark on a temporary stage with --mode full-zk.");
    return 1;
  }
  const { config } = loadConfig(flagString(flags, "config"));
  const tier = (flagString(flags, "tier") ?? config.tier) as DeploymentTier;
  const auth = requireProviderAuth(tier, { awsRegion: config.aws.region });
  if (!auth.ok) {
    if (asJson) printJson({ ok: false, errors: auth.errors, remediation: auth.remediation });
    else {
      console.error(`Authentication required:\n- ${auth.errors.join("\n- ")}`);
      if (auth.remediation.length) console.error(`\n${auth.remediation.join("\n")}`);
    }
    return 2;
  }

  const manifest = loadManifest(config.variant.id, stage)
    ?? resolveStageManifest(config, stage, buildSstEnv(config, tier, auth.env));
  if (!manifest) {
    const msg = `No deployment manifest found for ${config.variant.id}/${stage}. Deploy first with 'pnpm nf deploy --stage ${stage}'.`;
    if (asJson) printJson({ ok: false, error: msg });
    else console.error(msg);
    return 1;
  }

  const result = await runVerifyDeploy({
    cfg: config,
    manifest,
    stage,
    tier,
    mode,
    authEnv: auth.env,
    benchmark,
  });

  if (asJson) {
    printJson(result);
  } else {
    console.log(`Verify deploy (${stage}, mode=${mode}):`);
    for (const c of result.checks) {
      console.log(`  [${c.ok ? "PASS" : "FAIL"}] ${c.id}: ${c.detail}`);
    }
  }
  return result.ok ? 0 : 1;
}
