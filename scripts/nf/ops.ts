import timers from "node:timers/promises";
import { validateDeploymentStage, type NanoFetchConfig } from "./config.ts";
import { runCapture } from "./exec.ts";

type Role = "collector" | "temporary-prover";
type Host = { id: string; state: string };

export function stageHosts(cfg: NanoFetchConfig, stage: string, env: NodeJS.ProcessEnv) {
  validateDeploymentStage(cfg, stage, cfg.tier, env);
  if (!cfg.deployment) throw new Error("Missing Nitro deployment.");
  const project = cfg.variant.id;
  let started: string | undefined;
  function ec2(args: string[]) {
    const result = runCapture("aws", ["ec2", ...args], { env });
    if (!result.ok) throw new Error("EC2 operation failed. Check the stage inventory.");
    return result.stdout;
  }

  function inventory(role: Role): Host[] {
    const data: unknown = JSON.parse(ec2(["describe-instances", "--filters",
      "Name=tag:Project,Values=" + project, "Name=tag:Stage,Values=" + stage, "Name=tag:Role,Values=" + role,
      "Name=instance-state-name,Values=pending,running,stopping,stopped,shutting-down",
      "--query", "Reservations[].Instances[].{id:InstanceId,state:State.Name,tags:Tags}", "--output", "json"]));
    if (!Array.isArray(data)) throw new Error("Invalid EC2 inventory.");
    return data.map(host => {
      const expected = { Project: project, Stage: stage, Role: role };
      if (!host || typeof host.id !== "string" || !/^i-[a-f0-9]{17}$/.test(host.id) ||
          !["pending", "running", "stopping", "stopped", "shutting-down"].includes(host.state) ||
          !Array.isArray(host.tags) || !Object.entries(expected).every(([key, value]) =>
            host.tags.some((tag: { Key: string; Value: string }) => tag.Key === key && tag.Value === value))) {
        throw new Error("EC2 returned an invalid or out-of-scope instance.");
      }
      return { id: host.id, state: host.state };
    });
  }

  return {
    shutdown() {
      try {
        this.stopCollectors();
      } finally {
        this.terminateProvers();
      }
    },
    status() {
      return { collectors: inventory("collector"), provers: inventory("temporary-prover") };
    },
    async startCollector(instanceId: string) {
      const host = inventory("collector").find(h => h.id === instanceId);
      if (!host || host.state === "shutting-down") throw new Error("Missing stage collector.");
      started = host.id;
      if (host.state === "stopping") ec2(["wait", "instance-stopped", "--instance-ids", instanceId]);
      if (host.state === "stopped" || host.state === "stopping") {
        // The Spot request can still be changing state after EC2 reports the instance stopped.
        for (let retry = 0; ; retry++) {
          const result = runCapture("aws", ["ec2", "start-instances", "--instance-ids", instanceId], { env });
          if (result.ok) break;
          if (!/\((?:Client\.)?IncorrectSpotRequestState\)/.test(result.stderr)) {
            throw new Error("EC2 could not start the collector. Check the stage inventory.");
          }
          if (retry === 12) throw new Error("The Spot request did not allow the collector to restart after 12 retries.");
          await timers.setTimeout(10_000);
        }
      }
      ec2(["wait", "instance-running", "--instance-ids", instanceId]);
      return { alreadyRunning: host.state === "running" };
    },
    stopCollectors(preserveInstanceId?: string) {
      // The collector has a fixed IP. After checking its tags, keep the ID even if a later list fails.
      const hosts = started ? [{ id: started, state: "running" }] : inventory("collector");
      for (const { id, state } of hosts) {
        if (id === preserveInstanceId || state === "stopped" || state === "shutting-down") continue;
        if (state === "pending") ec2(["wait", "instance-running", "--instance-ids", id]);
        if (state !== "stopping") ec2(["stop-instances", "--instance-ids", id]);
        ec2(["wait", "instance-stopped", "--instance-ids", id]);
      }
    },
    terminateProvers() {
      const hosts = inventory("temporary-prover");
      const active = hosts.filter(host => host.state !== "shutting-down");
      if (active.length) ec2(["terminate-instances", "--instance-ids", ...active.map(host => host.id)]);
      if (hosts.length) ec2(["wait", "instance-terminated", "--instance-ids", ...hosts.map(host => host.id)]);
    },
  };
}

export async function verifiedCollectorBoot(
  url: string, region: string, token: string, expected: { replicaId: string; releaseTag: string; caHash: string },
) {
  const endpoint = new URL(url);
  const suffix = ".execute-api." + region + (region.startsWith("cn-") ? ".amazonaws.com.cn" : ".amazonaws.com");
  if (endpoint.protocol !== "https:" || endpoint.port || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash || !endpoint.hostname.endsWith(suffix) ||
      !/^[a-z0-9]+$/.test(endpoint.hostname.slice(0, -suffix.length)) || !/^\/api\/?$/.test(endpoint.pathname)) {
    throw new Error("Invalid collector endpoint.");
  }
  endpoint.pathname = "/api/health";
  const deadline = Date.now() + 300_000;
  for (let attempt = 0; attempt < 60 && Date.now() < deadline; attempt++) {
    try {
      const response = await fetch(endpoint, {
        redirect: "error", headers: { Authorization: "Bearer " + token },
        signal: AbortSignal.timeout(Math.min(10_000, Math.max(1, deadline - Date.now()))),
      });
      if (response.status === 401 || response.status === 403) return;
      const health: unknown = await response.json();
      if (response.ok && health && typeof health === "object" && "ok" in health && health.ok === true &&
          "ready" in health && health.ready === true) {
        if (!("protocolVersion" in health) || health.protocolVersion !== 2 ||
            !("replicaId" in health) || health.replicaId !== expected.replicaId ||
            !("releaseTag" in health) || health.releaseTag !== expected.releaseTag ||
            !("caHash" in health) || health.caHash !== expected.caHash ||
            !("bootGeneration" in health) || typeof health.bootGeneration !== "number" ||
            !Number.isSafeInteger(health.bootGeneration) || health.bootGeneration <= 0) return;
        return health.bootGeneration;
      }
    } catch {
      // API Gateway and the enclave can start at different times.
    }
    await timers.setTimeout(Math.min(5000, Math.max(0, deadline - Date.now())));
  }
}
