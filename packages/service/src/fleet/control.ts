export type InstanceState = "pending" | "running" | "stopping" | "stopped" | "shutting-down" | "terminated";
type Action = "status" | "start" | "stop";

export interface FleetControl {
  status(): Promise<InstanceState>;
  start(): Promise<InstanceState>;
  stop(): Promise<InstanceState>;
}

const states: ReadonlySet<unknown> = new Set<InstanceState>([
  "pending", "running", "stopping", "stopped", "shutting-down", "terminated",
]);

export function httpFleetControl(config: { url: string; token: string; allowLoopback?: boolean }): FleetControl {
  const url = new URL(config.url);
  const local = config.allowLoopback && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) || url.username
    || url.password || url.search || url.hash || !config.token.trim()) {
    throw new Error("The fleet controller needs an authenticated HTTPS URL.");
  }
  const call = async (action: Action): Promise<InstanceState> => {
    const response = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ action }),
      signal: AbortSignal.timeout(15_000),
      redirect: "manual",
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("The EC2 controller is unavailable.");
    }
    const value: unknown = await response.json();
    if (!value || typeof value !== "object" || !("state" in value) || !states.has(value.state)) {
      throw new Error("The EC2 controller returned an invalid state.");
    }
    return value.state as InstanceState;
  };
  return { status: () => call("status"), start: () => call("start"), stop: () => call("stop") };
}
