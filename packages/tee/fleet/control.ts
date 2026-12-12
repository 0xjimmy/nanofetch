import { timingSafeEqual } from "node:crypto";
import { DescribeInstancesCommand, EC2Client, StartInstancesCommand, StopInstancesCommand } from "@aws-sdk/client-ec2";

type FunctionRequest = {
  requestContext?: { http?: { method?: string } };
  headers?: Record<string, string | undefined>;
  body?: string;
  isBase64Encoded?: boolean;
};

type Action = "status" | "start" | "stop";
type HostState = "pending" | "running" | "stopping" | "stopped" | "shutting-down" | "terminated";

function response(statusCode: number, body: object) {
  return {
    statusCode,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    body: JSON.stringify(body),
  };
}

function authorized(headers: FunctionRequest["headers"], token: string): boolean {
  const header = Object.entries(headers ?? {}).find(([name]) => name.toLowerCase() === "authorization")?.[1];
  const supplied = Buffer.from(header ?? "");
  const expected = Buffer.from("Bearer " + token);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export function createFleetControl(options: {
  token: string;
  describe: () => Promise<HostState | undefined>;
  start: () => Promise<void>;
  stop: () => Promise<void>;
}) {
  const token = options.token.trim();
  return async (event: FunctionRequest) => {
    if (!token) return response(503, { code: "control_not_configured" });
    if (event.requestContext?.http?.method !== "POST") return response(405, { code: "method_not_allowed" });
    if (!authorized(event.headers, token)) return response(401, { code: "unauthorized" });
    if (event.isBase64Encoded || !event.body || event.body.length > 100) return response(400, { code: "invalid_request" });
    let action: Action;
    try {
      const body: unknown = JSON.parse(event.body);
      if (!body || typeof body !== "object" || Object.keys(body).length !== 1 || !("action" in body)
        || (body.action !== "status" && body.action !== "start" && body.action !== "stop")) {
        return response(400, { code: "invalid_request" });
      }
      action = body.action;
    } catch {
      return response(400, { code: "invalid_request" });
    }
    try {
      let state = await options.describe();
      if (!state) return response(503, { code: "host_unavailable" });
      try {
        if (action === "start" && state === "stopped") {
          await options.start();
          state = "pending";
        } else if (action === "stop" && state === "running") {
          await options.stop();
          state = "stopping";
        }
      } catch (error) {
        if (!(error instanceof Error) || error.name !== "IncorrectInstanceState") throw error;
        state = await options.describe();
        if (!state) return response(503, { code: "host_unavailable" });
      }
      return response(200, { state });
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      if (name === "InsufficientInstanceCapacity" || name === "SpotMaxPriceTooLow") {
        console.error(`fleet control: ${name}: ${error instanceof Error ? error.message : ""}`);
        return response(503, { code: "spot_capacity_unavailable", retryable: true });
      }
      return response(503, { code: "control_unavailable" });
    }
  };
}

const instanceId = process.env["NANOFETCH_INSTANCE_ID"];
const token = process.env["NANOFETCH_FLEET_CONTROL_TOKEN"];
const ec2 = new EC2Client({ maxAttempts: 2 });

export const handler = instanceId && token ? createFleetControl({
  token,
  async describe() {
    const result = await ec2.send(new DescribeInstancesCommand({ InstanceIds: [instanceId] }));
    return result.Reservations?.[0]?.Instances?.find((instance) => instance.InstanceId === instanceId)?.State?.Name;
  },
  async start() { await ec2.send(new StartInstancesCommand({ InstanceIds: [instanceId] })); },
  async stop() { await ec2.send(new StopInstancesCommand({ InstanceIds: [instanceId] })); },
}) : async () => response(503, { code: "control_not_configured" });
