import type { JobStep, JobStepName } from "../../../src/types.ts";
import type { GatewayFailure, RawObserveResponse } from "./api.ts";

export type Run =
  | { kind: "idle" }
  | { kind: "running"; jobId?: string; message: string }
  | { kind: "waiting"; jobId: string }
  | { kind: "completed"; jobId: string; steps: JobStep[] }
  | { kind: "challenge"; response: RawObserveResponse }
  | { kind: "failed"; jobId?: string; status?: number; failure: GatewayFailure };

const activeLabels = {
  auth_checked: "Checking access",
  fleet_ready: "Waiting for Nitro to start",
  cache_checked: "Checking the proof cache",
  prover_dispatched: "Waiting for the prover",
  nitro_fetched: "Fetching and attesting data",
  proof_generated: "Generating the proof",
  enclave_observed: "Checking the evidence",
  archived_r2: "Saving the observation",
  payment_settled: "Finalizing the request",
} satisfies Record<JobStepName, string>;

export function activeProofLabel(run: Run, steps?: ReadonlyArray<Pick<JobStep, "name" | "status">>): string | undefined {
  if (run.kind !== "running" && run.kind !== "waiting") return;
  const step = steps?.find((item) => item.status === "running");
  if (step) return activeLabels[step.name];
  return run.kind === "running" ? run.message : "Waiting for a job update";
}

export function takeProofSweep(run: Run, seen: Set<string>, visible: boolean): boolean {
  if (run.kind !== "completed" || seen.has(run.jobId)) return false;
  seen.add(run.jobId);
  return visible;
}

export function querySettled(run: Run): boolean | undefined {
  if (run.kind === "completed") return true;
  if (run.kind === "failed" || run.kind === "challenge") return false;
  return undefined;
}

export function verificationButtonState(result: "idle" | "running" | "passed" | "failed") {
  return {
    label: result === "failed" ? "Retry verification" : "Verify in browser",
    pending: result === "running" ? "Verifying…" : undefined,
    done: result === "passed" ? "Verified in browser" : undefined,
  };
}
