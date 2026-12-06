import type { FleetControl } from "../fleet/control.ts";
import type { ProverClient, ProverObserveOptions, ProverObserveResult } from "./client.ts";
import type { ProverHealth, ProverObserveRequest } from "../types.ts";

export interface WakingProverOptions {
  prover: ProverClient;
  fleet: FleetControl;
  pollIntervalMs?: number;
  wakeTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  onWakeLog?: (message: string) => void;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function createWakingProverClient(options: WakingProverOptions): ProverClient {
  const {
    prover,
    fleet,
    pollIntervalMs = 3_000,
    wakeTimeoutMs = 300_000,
    sleep = defaultSleep,
    onWakeLog = (message) => console.info(`[fleet] ${message}`),
  } = options;

  let waking: Promise<ProverHealth> | null = null;

  async function ensureAwake(): Promise<ProverHealth> {
    const initial = await prover.health();
    if (initial.ok) return initial;

    if (!waking) {
      waking = (async () => {
        const deadline = Date.now() + wakeTimeoutMs;
        let started = false;
        while (Date.now() < deadline) {
          const state = await fleet.status();
          if (state === "terminated" || state === "shutting-down") {
            throw new Error(`AWS Nitro host is ${state} and cannot be started.`);
          }
          if (state === "stopped") {
            onWakeLog("Starting stopped AWS Nitro host...");
            await fleet.start();
            started = true;
            await sleep(pollIntervalMs);
            continue;
          }
          if (state === "stopping" || state === "pending") {
            onWakeLog(`Waiting for AWS Nitro host (${state})...`);
            await sleep(pollIntervalMs);
            continue;
          }
          const health = await prover.health();
          if (health.ok) {
            onWakeLog(started ? "AWS Nitro host started and ready." : "AWS Nitro host ready.");
            return health;
          }
          onWakeLog("Waiting for Nitro prover readiness...");
          await sleep(pollIntervalMs);
        }
        throw new Error(`AWS Nitro host did not become ready within ${Math.round(wakeTimeoutMs / 1000)}s.`);
      })().finally(() => {
        waking = null;
      });
    }

    return waking;
  }

  return {
    get configured(): boolean {
      return prover.configured;
    },

    async health(): Promise<ProverHealth> {
      const current = await prover.health();
      if (current.ok) return current;
      try {
        const fleetState = await fleet.status();
        return {
          ...current,
          raw: {
            ...(current.raw ?? {}),
            fleetState,
          },
        };
      } catch {
        return current;
      }
    },

    async observe(request: ProverObserveRequest, observeOptions?: ProverObserveOptions): Promise<ProverObserveResult> {
      const health = await ensureAwake();
      return prover.observe(request, { ...observeOptions, health });
    },
  };
}
