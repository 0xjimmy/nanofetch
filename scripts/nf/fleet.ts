import { parseArgs } from "node:util";
import { loadConfig, validateDeploymentStage } from "./config.ts";
import { deploymentDoctor } from "./doctor.ts";
import { printJson } from "./exec.ts";
import { collectorHealthy, stageHosts } from "./ops.ts";
import { readStageSecretsMap } from "./secrets.ts";
import { readStageOutputs } from "./state.ts";

export async function handleFleetCommand(argv: string[]) {
  const { positionals, values } = parseArgs({
    args: argv, allowPositionals: true, options: {
      config: { type: "string" }, stage: { type: "string" }, yes: { type: "boolean" },
      json: { type: "boolean" }, help: { type: "boolean", short: "h" },
    },
  });
  const [action] = positionals;
  if (values.help) {
    console.log("pnpm nf fleet <status|start|stop> --stage v1-<name> --config <path> [--yes] [--json]\n" +
      "Start and stop require --yes. Start leaves the collector running. Stop also releases temporary provers.");
    return 0;
  }
  const stage = values.stage;
  if (!stage || positionals.length !== 1 || !["status", "start", "stop"].includes(action) ||
      (action !== "status" && !values.yes)) {
    throw new Error("Choose fleet status, start or stop with --stage. Include --yes for start or stop.");
  }
  const { config, path } = loadConfig(values.config);
  if (!config.deployment) throw new Error("Supply a V1 deployment configuration.");
  validateDeploymentStage(config, stage, config.tier);
  // Inspection and shutdown must remain available after a local artifact expires.
  const { report, env, release } = await deploymentDoctor(config, path, stage, action === "start" ? "deploy" : "destroy");
  if (!env) {
    printJson(report);
    return report.exitCode;
  }

  const hosts = stageHosts(config, stage, env);
  if (action === "start") {
    const outputs = readStageOutputs(stage, env);
    const token = readStageSecretsMap(stage, env).get("ProverToken");
    if (!release || outputs.stage !== stage || outputs.variantId !== config.variant.id ||
        outputs.manifestDigest !== config.deployment.verifier.manifest ||
        !outputs.instanceId || !outputs.collectorUrl || !token || !/^[a-f0-9]{64}$/.test(token)) {
      throw new Error("Stage outputs or collector credentials do not match the deployment.");
    }
    try {
      hosts.startCollector(outputs.instanceId);
      if (!await collectorHealthy(outputs.collectorUrl, config.aws.region, token, { ...release, replicaId: outputs.instanceId })) {
        throw new Error("Collector health check failed.");
      }
    } catch (error) {
      hosts.stopCollectors();
      hosts.terminateProvers();
      throw error;
    }
  } else if (action === "stop") {
    hosts.stopCollectors();
    hosts.terminateProvers();
  }
  printJson({ ok: true, stage, ...hosts.status() });
  return 0;
}
