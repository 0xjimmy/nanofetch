import {
  EC2Client, paginateDescribeInstances, RunInstancesCommand, TerminateInstancesCommand,
  type Filter, type Instance,
} from "@aws-sdk/client-ec2";
import { authorized, isJobId, isManifest, issueTicket, objectBody, proverIp, response, type Request } from "./service.ts";

type FleetEvent = Request & {
  rawPath?: string;
  rawQueryString?: string;
  requestContext?: { http?: { method?: string } };
  source?: string;
  "detail-type"?: string;
};

type Job = { jobId: string; market: "spot" | "on-demand" };
type Command = Job & { command: "start" | "status" | "release" };
const lifetimeMs = 20 * 60_000;

function parseCommand(event: FleetEvent, manifest: string): Command | undefined {
  const data = objectBody(event, 1024);
  if (!data || Object.keys(data).length !== 4 || !isManifest(data.manifestDigest)) return;
  const { command, jobId, market } = data;
  if (command !== "release" && data.manifestDigest !== manifest) return;
  if ((command === "start" || command === "status" || command === "release") &&
      isJobId(jobId) && (market === "spot" || market === "on-demand")) return { command, jobId, market };
}

function state(value: "pending" | "lost" | "released") {
  return response(200, { ok: true, state: value });
}

export function createFleet(env: NodeJS.ProcessEnv, ec2: EC2Client) {
  const { FLEET_TOKEN, TICKET_SECRET, MANIFEST_DIGEST, LAUNCH_TEMPLATE_ID, LAUNCH_TEMPLATE_VERSION,
    STAGE = "", PROJECT = "", SUBNET_ID } = env;
  const owner = { Project: PROJECT, Stage: STAGE, Role: "temporary-prover" };
  const scope = Object.entries(owner).map(([key, value]) => ({ Name: "tag:" + key, Values: [value] }));

  function owned(instance: Instance, job?: Job) {
    const tags = new Map(instance.Tags?.map(tag => [tag.Key, tag.Value]));
    const id = tags.get("JobId");
    const market = tags.get("Market");
    return !!instance.InstanceId && isJobId(id) && instance.ClientToken === id &&
      (!job || (job.jobId === id && job.market === market)) &&
      ((market === "spot" && instance.InstanceLifecycle === "spot") ||
        (market === "on-demand" && !instance.InstanceLifecycle)) &&
      Object.entries(owner).every(([key, value]) => tags.get(key) === value) &&
      tags.get("aws:ec2launchtemplate:id") === LAUNCH_TEMPLATE_ID &&
      (instance.State?.Name === "terminated" || (instance.SubnetId === SUBNET_ID &&
        (!instance.PrivateIpAddress || instance.PrivateIpAddress === proverIp)));
  }

  async function inventory(filters: Filter[], signal: AbortSignal) {
    const instances: Instance[] = [];
    const pages = paginateDescribeInstances({ client: ec2, pageSize: 100 }, { Filters: filters }, { abortSignal: signal });
    for await (const page of pages) {
      for (const reservation of page.Reservations ?? []) instances.push(...reservation.Instances ?? []);
    }
    return instances;
  }

  async function terminate(instance: Instance, signal: AbortSignal) {
    if (!instance.InstanceId || instance.State?.Name === "shutting-down") return;
    await ec2.send(new TerminateInstancesCommand({ InstanceIds: [instance.InstanceId] }), { abortSignal: signal });
  }

  async function start(job: Job, signal: AbortSignal) {
    // A fixed primary address in the template also excludes concurrent launches before EC2 lists them.
    const pool = await inventory(scope, signal);
    if (pool.some(host => host.State?.Name !== "terminated")) return response(409, { code: "fleet_busy" });
    const tags = { ...owner, JobId: job.jobId, Market: job.market };
    try {
      await ec2.send(new RunInstancesCommand({
        ClientToken: job.jobId, MinCount: 1, MaxCount: 1,
        LaunchTemplate: { LaunchTemplateId: LAUNCH_TEMPLATE_ID, Version: LAUNCH_TEMPLATE_VERSION },
        TagSpecifications: [{ ResourceType: "instance", Tags: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })) }],
        ...(job.market === "spot" ? {
          InstanceMarketOptions: {
            MarketType: "spot",
            SpotOptions: { SpotInstanceType: "one-time", InstanceInterruptionBehavior: "terminate" },
          },
        } : {}),
      }), { abortSignal: signal });
      return state("pending");
    } catch (error) {
      if (error instanceof Error && ["InsufficientInstanceCapacity", "InsufficientHostCapacity",
        "MaxSpotInstanceCountExceeded", "SpotMaxPriceTooLow"].includes(error.name)) return state("lost");
      throw error;
    }
  }

  return async (event: FleetEvent) => {
    const scheduled = !event.requestContext && !event.rawPath && !event.body &&
      event.source === "aws.events" && event["detail-type"] === "Scheduled Event";
    const signal = AbortSignal.timeout(12_000);
    try {
      if (!STAGE.trim() || !PROJECT.trim() || !SUBNET_ID?.trim() || !LAUNCH_TEMPLATE_ID?.trim() ||
          !/^[1-9][0-9]*$/.test(LAUNCH_TEMPLATE_VERSION ?? "")) throw new Error("Missing fleet configuration");
      if (scheduled) {
        for (const host of await inventory(scope, signal)) {
          if (owned(host) && host.State?.Name !== "terminated" && host.LaunchTime &&
              host.LaunchTime.getTime() + lifetimeMs <= Date.now()) await terminate(host, signal);
        }
        return response(200, { ok: true });
      }
      if (!FLEET_TOKEN?.trim() || !TICKET_SECRET?.trim() || !isManifest(MANIFEST_DIGEST)) {
        return response(503, { code: "fleet_not_configured" });
      }
      if (!authorized(event, FLEET_TOKEN)) return response(401, { code: "unauthorized" });
      if (event.rawPath !== "/" || event.rawQueryString || event.requestContext?.http?.method !== "POST") {
        return response(404, { code: "not_found" });
      }
      const job = parseCommand(event, MANIFEST_DIGEST);
      if (!job) return response(400, { code: "invalid_request" });
      const hosts = await inventory([{ Name: "client-token", Values: [job.jobId] }], signal);
      // A tag lookup also catches a late launch or a job tagged with the wrong client token.
      if (!hosts.length && job.command === "release") {
        hosts.push(...await inventory([...scope, { Name: "tag:JobId", Values: [job.jobId] }], signal));
      }
      const host = hosts[0];
      if (!host) {
        if (job.command === "start") return await start(job, signal);
        return state(job.command === "release" ? "released" : "lost");
      }
      if (hosts.length !== 1 || !owned(host, job)) return response(409, { code: "ownership_mismatch" });
      const current = host.State?.Name;
      if (current === "terminated") return state(job.command === "release" ? "released" : "lost");
      if (job.command === "release") {
        await terminate(host, signal);
        return state("pending");
      }
      const deadline = (host.LaunchTime?.getTime() ?? 0) + lifetimeMs;
      if (deadline <= Date.now() || !host.Tags?.some(tag =>
        tag.Key === "aws:ec2launchtemplate:version" && tag.Value === LAUNCH_TEMPLATE_VERSION)) return state("lost");
      if (current === "pending") return state("pending");
      if (current !== "running" || host.PrivateIpAddress !== proverIp) return state("lost");
      const ticket = issueTicket(TICKET_SECRET, MANIFEST_DIGEST, job.jobId, deadline);
      return response(200, { ok: true, state: "running", ticket });
    } catch {
      if (scheduled) throw new Error("Fleet cleanup failed");
      return response(503, { code: "fleet_unavailable" });
    }
  };
}

export const handler = createFleet(process.env, new EC2Client({ maxAttempts: 2 }));
