import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  DescribeInstancesCommand, EC2Client, RunInstancesCommand, TerminateInstancesCommand, type Instance,
} from "@aws-sdk/client-ec2";
import { verifyTicket } from "./service.ts";
import { createFleet } from "./handler.ts";

const jobId = "a".repeat(64);
const manifestDigest = "0x" + "b".repeat(64);
const env = {
  FLEET_TOKEN: "fleet", TICKET_SECRET: "secret", MANIFEST_DIGEST: manifestDigest,
  STAGE: "test", PROJECT: "nf", SUBNET_ID: "subnet-test", LAUNCH_TEMPLATE_ID: "lt-test", LAUNCH_TEMPLATE_VERSION: "7",
};
const event = (command: string, extra = {}) => ({
  rawPath: "/", requestContext: { http: { method: "POST" } }, headers: { Authorization: "Bearer fleet" },
  body: JSON.stringify({ jobId, command, market: "spot", manifestDigest, ...extra }),
});
const sweep = { source: "aws.events", "detail-type": "Scheduled Event" };
function instance(tags = {}): Instance {
  return {
    InstanceId: "i-test", SubnetId: env.SUBNET_ID, ClientToken: jobId, InstanceLifecycle: "spot",
    State: { Name: "running" }, LaunchTime: new Date(), PrivateIpAddress: "10.42.1.20",
    Tags: Object.entries({
      Project: "nf", Stage: "test", Role: "temporary-prover", JobId: jobId, Market: "spot",
      "aws:ec2launchtemplate:id": "lt-test", "aws:ec2launchtemplate:version": "7", ...tags,
    }).map(([Key, Value]) => ({ Key, Value })),
  };
}

function setup(t: TestContext, launchError?: string) {
  const ec2 = new EC2Client({});
  const hosts: Instance[] = [];
  const launches: RunInstancesCommand["input"][] = [];
  const terminated: string[][] = [];
  const send = t.mock.method(ec2, "send", async (cmd: DescribeInstancesCommand | RunInstancesCommand | TerminateInstancesCommand) => {
    if (cmd instanceof DescribeInstancesCommand) {
      const token = cmd.input.Filters?.find(f => f.Name === "client-token")?.Values?.[0];
      return { Reservations: [{ Instances: hosts.filter(i => !token || token === i.ClientToken) }] };
    }
    if (cmd instanceof RunInstancesCommand) {
      launches.push(cmd.input);
      if (launchError) throw Object.assign(new Error("private details"), { name: launchError });
    } else terminated.push(cmd.input.InstanceIds ?? []);
    return {};
  });
  // A fresh Lambda for each invocation must recover from EC2 alone.
  const invoke = (input: Parameters<ReturnType<typeof createFleet>>[0]) => createFleet(env, ec2)(input);
  const call = async (command: string, extra = {}) => JSON.parse((await invoke(event(command, extra))).body);
  return { hosts, send, launches, terminated, invoke, call };
}

test("only authenticated, pinned jobs and scheduled events can use EC2", async t => {
  const { invoke, send } = setup(t);
  const request = event("start");
  for (const invalid of [
    { ...request, headers: {}, ...sweep }, { ...request, rawPath: "/start" }, { ...request, rawQueryString: "x=1" },
    { ...request, isBase64Encoded: true }, event("start", { instanceId: "i-target" }), event("start", { jobId: "0x" + jobId }),
    event("start", { market: "other" }), event("start", { manifestDigest: "other" }), event("terminate"),
    { ...sweep, source: "fake" }, { ...sweep, "detail-type": "other" },
  ]) assert.ok((await invoke(invalid)).statusCode >= 400);
  assert.equal(send.mock.callCount(), 0);
});

test("only release accepts a previous manifest after rotation", async t => {
  const { hosts, invoke, call, terminated } = setup(t);
  const previous = { manifestDigest: "0x" + "c".repeat(64) };
  const host = instance({ "aws:ec2launchtemplate:version": "6" });
  hosts.push(host);
  for (const command of ["start", "status"]) assert.equal((await invoke(event(command, previous))).statusCode, 400);
  assert.equal((await invoke(event("release", { manifestDigest: "bad" }))).statusCode, 400);
  assert.equal((await call("release", previous)).state, "pending");
  assert.deepEqual(terminated, [["i-test"]]);
  host.State = { Name: "terminated" };
  assert.equal((await call("release", previous)).state, "released");
});

test("reports capacity loss separately from an uncertain EC2 result", async t => {
  const spot = setup(t, "InsufficientInstanceCapacity");
  assert.deepEqual(await spot.call("start"), { ok: true, state: "lost" });
  const timeout = setup(t, "TimeoutError");
  assert.deepEqual(await timeout.call("start"), { code: "fleet_unavailable" });
  await timeout.call("start");
  assert.deepEqual(timeout.launches.map(input => input.ClientToken), [jobId, jobId]);
});

test("restart recovers the same Spot attempt and blocks fallback until EC2 confirms termination", async t => {
  const { call, hosts, launches, terminated } = setup(t);
  const fallback = { market: "on-demand", jobId: "c".repeat(64) };
  assert.equal((await call("start")).state, "pending");
  const launch = launches[0];
  assert.deepEqual(launch?.LaunchTemplate, { LaunchTemplateId: "lt-test", Version: "7" });
  assert.equal(launch?.ClientToken, jobId);
  assert.equal(launch?.MaxCount, 1);
  assert.deepEqual(launch?.InstanceMarketOptions, {
    MarketType: "spot", SpotOptions: { SpotInstanceType: "one-time", InstanceInterruptionBehavior: "terminate" },
  });
  assert.deepEqual(Object.fromEntries(launch?.TagSpecifications?.[0]?.Tags?.map(t => [t.Key, t.Value]) ?? []),
    { Project: "nf", Stage: "test", Role: "temporary-prover", JobId: jobId, Market: "spot" });
  const host = instance();
  hosts.push(host);
  const restart = await call("start");
  assert.equal(restart.state, "running");
  assert.equal(verifyTicket(restart.ticket, env.TICKET_SECRET, manifestDigest)?.jobId, jobId);
  assert.equal((await call("release")).state, "pending");
  host.State = { Name: "shutting-down" };
  assert.equal((await call("release")).state, "pending");
  assert.equal((await call("start", fallback)).code, "fleet_busy");
  assert.equal(launches.length, 1);
  host.State = { Name: "terminated" };
  assert.equal((await call("release")).state, "released");
  assert.equal((await call("start")).state, "lost");
  assert.deepEqual(terminated, [["i-test"]]);
  assert.equal((await call("start", fallback)).state, "pending");
  assert.equal(launches[1]?.ClientToken, fallback.jobId);
  assert.equal(launches[1]?.InstanceMarketOptions, undefined);
});

test("release tolerates no launch and the reaper catches late starts only in this fleet", async t => {
  const { call, hosts, invoke, terminated } = setup(t);
  assert.equal((await call("release")).state, "released");
  const LaunchTime = new Date(Date.now() - 21 * 60_000);
  for (const tags of [{ Stage: "foreign" }, { Role: "collector" }, { JobId: "c".repeat(64) }, { Market: "on-demand" }]) {
    hosts[0] = { ...instance(tags), LaunchTime };
    assert.equal((await call("release")).code, "ownership_mismatch");
    await invoke(sweep);
  }
  hosts[0] = { ...instance(), LaunchTime, State: { Name: "pending" } };
  hosts.push({ ...instance(), InstanceId: "i-fresh" });
  await invoke(sweep);
  assert.deepEqual(terminated, [["i-test"]]);
});
