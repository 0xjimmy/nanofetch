import { parseArgs } from "node:util";
import { createNanoFetchClient } from "@nanofetch/sdk";
import { loadConfig, type NanoFetchConfig } from "./config.ts";
import { applyRemoteD1Migrations } from "./d1.ts";
import { deploymentDoctor, printReport, serviceBuilt } from "./doctor.ts";
import { printJson, runStreaming } from "./exec.ts";
import { stageHosts, verifiedCollectorBoot } from "./ops.ts";
import { ensureStageSecrets, readStageSecretsMap } from "./secrets.ts";
import { readStageOutputs } from "./state.ts";

function gatewayHealth(baseUrl: string) {
  return createNanoFetchClient({ baseUrl,
    requestFetch: (url, init) => fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(15000) }) }).getHealth();
}

async function runningCollector(
  config: NanoFetchConfig, env: NodeJS.ProcessEnv, hosts: ReturnType<typeof stageHosts>,
  token: string, release: { releaseTag: string; caHash: string },
) {
  const { collectors } = hosts.status();
  const running = collectors.find(host => host.state === "running");
  if (!running) return;
  const before = readStageOutputs("production", env);
  if (collectors.length !== 1 || before.stage !== "production" || before.variantId !== config.variant.id ||
      before.instanceId !== running.id || !before.collectorUrl || !before.manifestDigest) {
    throw new Error("Production inventory and stage outputs disagree.");
  }
  if (before.manifestDigest !== config.deployment?.verifier.manifest) return;
  const boot = await verifiedCollectorBoot(before.collectorUrl, config.aws.region, token, { ...release, replicaId: running.id });
  if (!boot || !before.workerUrl?.startsWith("https://")) throw new Error("Cannot verify the production collector.");
  // The gateway checks the active slot and its registration proof. A running EC2 instance alone is insufficient.
  const health = await gatewayHealth(before.workerUrl);
  if (health.ok && health.ready && health.collector === "ready") {
    return { instanceId: running.id, collectorUrl: before.collectorUrl, boot };
  }
}

export async function handleDeployCommand(argv: string[]) {
  const { values } = parseArgs({ args: argv, options: {
    stage: { type: "string" }, config: { type: "string" }, "dry-run": { type: "boolean" },
    "stop-after-verify": { type: "boolean", default: true },
    "preserve-running-collector": { type: "boolean" },
    json: { type: "boolean" }, help: { type: "boolean", short: "h" },
  } });
  if (values.help) {
    console.log("pnpm nf deploy --stage <stage> [--config <path>] [--dry-run] [--stop-after-verify] [--preserve-running-collector] [--json]\n" +
      "Deployment stops the collector by default. Production can preserve an unchanged, verified collector.");
    return 0;
  }
  const { stage, json, "dry-run": dryRun, "preserve-running-collector": preserve } = values;
  if (!stage) throw new Error("Specify --stage.");
  if (preserve && stage !== "production") throw new Error("Only production can preserve a running collector.");
  const { config, path } = loadConfig(values.config);
  const { report, env, release } = await deploymentDoctor(config, path, stage, "deploy");
  if (!env) return printReport(report, json);

  let phase = "build-web";
  try {
    if (!dryRun) {
      if (env.GITHUB_ACTIONS !== "true") {
        const build = await runStreaming("pnpm", ["--dir", "packages/service", "run", "build"], { env, silent: true });
        if (!build.ok) throw new Error();
      }
      if (!serviceBuilt()) throw new Error();
    }
    phase = "secrets";
    if (!ensureStageSecrets({ cfg: config, stage, authEnv: env, dryRun }).ok) throw new Error();
    if (dryRun) {
      printJson({ ok: true, stage, dryRun });
      return 0;
    }
    const hosts = config.deployment ? stageHosts(config, stage, env) : undefined;
    const token = hosts ? readStageSecretsMap(stage, env).get("ProverToken") ?? "" : "";
    if (hosts && !/^[a-f0-9]{64}$/.test(token)) throw new Error();

    phase = "collector-preflight";
    let keep = preserve && hosts && release ? await runningCollector(config, env, hosts, token, release) : undefined;
    let outputs;
    try {
      phase = "sst-deploy";
      if (!(await runStreaming("sst", ["deploy", "--stage", stage], { env, silent: true })).ok) throw new Error();
      phase = "sst-outputs";
      outputs = readStageOutputs(stage, env);
      const { instanceId, collectorUrl, d1Id, workerUrl, artifactBucket } = outputs;
      if (outputs.stage !== stage || outputs.variantId !== config.variant.id || !workerUrl || !d1Id ||
          outputs.manifestDigest !== config.deployment?.verifier.manifest) throw new Error();
      phase = "d1-migrate";
      if (!applyRemoteD1Migrations({ stage, d1Id, cfEnv: env }).ok) throw new Error();
      if (hosts) {
        phase = "collector-start";
        if (!instanceId || !collectorUrl || !artifactBucket || !release) throw new Error();
        const { alreadyRunning } = await hosts.startCollector(instanceId);
        if (!alreadyRunning) keep = undefined;
        phase = "collector-health";
        const boot = await verifiedCollectorBoot(collectorUrl, config.aws.region, token, { ...release, replicaId: instanceId });
        if (!boot) throw new Error();
        if (keep && (keep.instanceId !== instanceId || keep.collectorUrl !== collectorUrl || keep.boot !== boot)) {
          keep = undefined;
        }
      } else {
        phase = "worker-health";
        if (!(await gatewayHealth(workerUrl)).ok) throw new Error();
      }
    } finally {
      // SST can launch a replacement before saving outputs. Protect the original host and its renewal on failure.
      try {
        if (keep) hosts?.stopCollectors(keep.instanceId);
        else hosts?.shutdown();
      } catch {
        phase = "collector-stop";
        throw new Error();
      }
    }
    const { workerUrl, instanceId, manifestDigest, collectorUrl } = outputs;
    const ec2StoppedAfterVerify = !!hosts && !keep;
    if (json) printJson({ ok: true, stage, workerUrl, instanceId, manifestDigest, collectorUrl,
      ec2StoppedAfterVerify, collectorPreserved: !!keep });
    else console.log(`Verified stage '${stage}' at ${workerUrl}.` +
      (keep ? " Preserved the running collector." : ec2StoppedAfterVerify ? " Stopped the collector." : ""));
    return 0;
  } catch {
    const error = phase === "collector-stop" ? "Check the stage immediately. A collector or prover may still be running."
      : "Deployment failed during " + phase + ".";
    if (json) printJson({ ok: false, stage, phase, error });
    else console.error(error);
    return 1;
  }
}
