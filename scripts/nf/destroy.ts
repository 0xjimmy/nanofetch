import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { loadConfig, type NanoFetchConfig } from "./config.ts";
import { deploymentDoctor, printReport } from "./doctor.ts";
import { printJson, runCapture, runStreaming } from "./exec.ts";
import { stageHosts } from "./ops.ts";
import { readStageOutputs } from "./state.ts";

export async function handleDestroyCommand(argv: string[]) {
  const { values } = parseArgs({ args: argv, options: {
    stage: { type: "string" }, config: { type: "string" }, yes: { type: "boolean" },
    "confirm-production": { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" },
  } });
  if (values.help) {
    console.log("pnpm nf destroy --stage <stage> --yes [--config <path>] [--json]\n" +
      "Production requires --confirm-production <variant>-production.");
    return 0;
  }
  const { stage, json } = values;
  if (!stage) throw new Error("Specify --stage.");
  const { config, path } = loadConfig(values.config);
  if (stage === "production") {
    const expected = config.variant.id + "-production";
    if (values["confirm-production"] !== expected) throw new Error("Specify --confirm-production " + expected);
  } else if (!values.yes) throw new Error("Confirm removal with --yes.");

  const { report, env } = await deploymentDoctor(config, path, stage, "destroy");
  if (!env) return printReport(report, json);
  const outputs = readStageOutputs(stage, env);
  if ((outputs.stage && outputs.stage !== stage) || (outputs.variantId && outputs.variantId !== config.variant.id) ||
      (!config.deployment && (outputs.instanceId || outputs.manifestDigest || outputs.artifactBucket))) {
    throw new Error("Use the configuration for the selected SST stage.");
  }
  const verify = config.deployment && prepareRemoval(config, stage, env, outputs);
  if (!(await runStreaming("sst", ["remove", "--stage", stage], { env, silent: true })).ok) {
    throw new Error("Could not remove the SST stage.");
  }
  const deadline = Date.now() + 180_000;
  let remaining = verify?.() ?? [];
  while (verify && remaining.length && Date.now() < deadline) {
    await delay(3000);
    remaining = verify();
  }
  const ok = remaining.length === 0;
  if (json) printJson({ ok, stage, remainingOrphans: remaining });
  else if (ok) console.log(`Removed stage '${stage}'.`);
  else console.error("Remaining or unreadable resources: " + remaining.join(", "));
  return ok ? 0 : 1;
}

function prepareRemoval(config: NanoFetchConfig, stage: string, env: NodeJS.ProcessEnv, outputs: Record<string, string>) {
  const tags = ["Name=tag:Project,Values=" + config.variant.id, "Name=tag:Stage,Values=" + stage];
  const live = "Name=state,Values=open,active,disabled";
  function describe(resource: string, filters: string[], query: string, format = "text") {
    return runCapture("aws", ["ec2", "describe-" + resource, "--filters", ...filters,
      "--query", query, "--output", format], { env });
  }
  // Save IDs before termination. Some attached resources have no stage tags.
  const inventory = describe("instances", tags,
    "Reservations[].Instances[].{volumes:BlockDeviceMappings[].Ebs.VolumeId,interfaces:NetworkInterfaces[].NetworkInterfaceId}", "json");
  if (!inventory.ok) throw new Error("Cannot list stage instances.");
  const rows: unknown = JSON.parse(inventory.stdout);
  if (!Array.isArray(rows)) throw new Error("Invalid stage inventory.");
  const volumes = rows.flatMap(row => row.volumes ?? []);
  const interfaces = rows.flatMap(row => row.interfaces ?? []);
  stageHosts(config, stage, env).shutdown();
  const requests = describe("spot-instance-requests", [...tags, "Name=tag:Role,Values=collector", live],
    "SpotInstanceRequests[].SpotInstanceRequestId");
  if (!requests.ok) throw new Error("Cannot list persistent Spot requests.");
  const ids = requests.stdout.trim().split(/\s+/).filter(Boolean);
  if (ids.length && !runCapture("aws", ["ec2", "cancel-spot-instance-requests", "--spot-instance-request-ids", ...ids], { env }).ok) {
    throw new Error("Could not cancel the stage Spot requests.");
  }

  return function remainingResources() {
    const remaining: string[] = [];
    function empty(resource: string, key: string, filters = tags) {
      const result = describe(resource, filters, "length(" + key + ")");
      if (!result.ok || result.stdout.trim() !== "0") remaining.push(resource);
    }
    empty("instances", "Reservations[].Instances[]", [...tags,
      "Name=instance-state-name,Values=pending,running,stopping,stopped,shutting-down"]);
    empty("spot-instance-requests", "SpotInstanceRequests", [...tags, live]);
    if (ids.length) empty("spot-instance-requests", "SpotInstanceRequests", ["Name=spot-instance-request-id,Values=" + ids.join(","), live]);
    if (volumes.length) empty("volumes", "Volumes", ["Name=volume-id,Values=" + volumes.join(",")]);
    if (interfaces.length) empty("network-interfaces", "NetworkInterfaces", ["Name=network-interface-id,Values=" + interfaces.join(",")]);
    for (const [resource, key] of Object.entries({
      volumes: "Volumes", vpcs: "Vpcs", subnets: "Subnets", "security-groups": "SecurityGroups",
      "route-tables": "RouteTables", "internet-gateways": "InternetGateways", "network-interfaces": "NetworkInterfaces",
      "launch-templates": "LaunchTemplates",
    })) empty(resource, key);

    function absent(id: string, args: string[], missing: RegExp) {
      if (!id) return;
      const result = runCapture("aws", [...args, id], { env });
      if (result.ok || !missing.test(result.stderr)) remaining.push(id);
    }
    absent(outputs.artifactBucket, ["s3api", "head-bucket", "--bucket"], /\b404\b|NoSuchBucket/);
    absent(outputs.roleName, ["iam", "get-role", "--role-name"], /NoSuchEntity/);
    absent(outputs.instanceProfileName, ["iam", "get-instance-profile", "--instance-profile-name"], /NoSuchEntity/);
    return remaining;
  };
}
