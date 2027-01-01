import { parseArgs } from "node:util";
import { createNanoFetchClient } from "@nanofetch/sdk";
import { loadConfig } from "./config.ts";
import { applyRemoteD1Migrations } from "./d1.ts";
import { deploymentDoctor, printReport, serviceBuilt } from "./doctor.ts";
import { printJson, runStreaming } from "./exec.ts";
import { collectorHealthy, stageHosts } from "./ops.ts";
import { ensureStageSecrets, readStageSecretsMap } from "./secrets.ts";
import { readStageOutputs } from "./state.ts";

export async function handleDeployCommand(argv: string[]) {
  const { values } = parseArgs({ args: argv, options: {
    stage: { type: "string" }, config: { type: "string" }, "dry-run": { type: "boolean" },
    "stop-after-verify": { type: "boolean", default: true },
    json: { type: "boolean" }, help: { type: "boolean", short: "h" },
  } });
  if (values.help) {
    console.log("pnpm nf deploy --stage <stage> [--config <path>] [--dry-run] [--stop-after-verify] [--json]\n" +
      "Deployment always stops the collector and releases temporary provers.");
    return 0;
  }
  const { stage, json, "dry-run": dryRun } = values;
  if (!stage) throw new Error("Specify --stage.");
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
        await hosts.startCollector(instanceId);
        phase = "collector-health";
        if (!await collectorHealthy(collectorUrl, config.aws.region, token, { ...release, replicaId: instanceId })) throw new Error();
      } else {
        phase = "worker-health";
        const client = createNanoFetchClient({ baseUrl: workerUrl,
          requestFetch: (url, init) => fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(15000) }) });
        if (!(await client.getHealth()).ok) throw new Error();
      }
    } finally {
      // SST can launch the collector before it saves the stage outputs.
      try {
        hosts?.shutdown();
      } catch {
        phase = "collector-stop";
        throw new Error();
      }
    }
    const { workerUrl, instanceId, manifestDigest, collectorUrl } = outputs;
    if (json) printJson({ ok: true, stage, workerUrl, instanceId, manifestDigest, collectorUrl, ec2StoppedAfterVerify: !!hosts });
    else console.log(`Verified stage '${stage}' at ${workerUrl}.` + (hosts ? " Stopped the collector." : ""));
    return 0;
  } catch {
    const error = phase === "collector-stop" ? "Check the stage immediately. A collector or prover may still be running."
      : "Deployment failed during " + phase + ".";
    if (json) printJson({ ok: false, stage, phase, error });
    else console.error(error);
    return 1;
  }
}
