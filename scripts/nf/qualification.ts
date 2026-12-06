import type { FleetControl } from "../../packages/service/src/fleet/control.ts";
import type { ProverClient } from "../../packages/service/src/prover/client.ts";

async function waitUntil(check: () => Promise<boolean>, description: string) {
  const deadline = Date.now() + 10 * 60_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 2000));
  }
  throw new Error("Timed out waiting for " + description);
}

export async function stopQualificationHost(fleet: FleetControl) {
  await fleet.stop();
  await waitUntil(async () => (await fleet.status()) === "stopped", "EC2 to stop");
}
export async function wakeQualificationHost(fleet: FleetControl, prover: ProverClient) {
  const started = performance.now();
  await fleet.start();
  await waitUntil(async () => {
    try {
      const health = await prover.health();
      return health.ok && health.zkEnabled === true;
    } catch {
      return false;
    }
  }, "the measured enclave and proof worker");
  return Math.round(performance.now() - started);
}

export interface ProofTiming {
  enclaveMs: number;
  proofMs: number;
}
function distribution(values: number[]) {
  const sorted = [...values].sort((left, right) => left - right);
  return {
    p50: sorted[Math.ceil(sorted.length * 0.5) - 1]!,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1]!,
  };
}

export async function qualifyHardware(
  fleet: FleetControl,
  prover: ProverClient,
  observe: () => Promise<ProofTiming>,
) {
  const wakes = [],
    warm: ProofTiming[] = [];
  try {
    for (let i = 0; i < 5; i++) {
      await stopQualificationHost(fleet);
      const start = performance.now();
      const readyMs = await wakeQualificationHost(fleet, prover);
      const first = await observe();
      wakes.push({ readyMs, firstVerifiedMs: Math.round(performance.now() - start), ...first });
    }
    const start = performance.now();
    for (let i = 0; i < 100; i++) warm.push(await observe());
    const busyMs = Math.round(performance.now() - start);
    const health = await prover.health();
    const peakRssKiB = health.raw?.["workerPeakRssKiB"];
    if (typeof peakRssKiB !== "number" || !Number.isSafeInteger(peakRssKiB) || peakRssKiB <= 0)
      throw new Error("Missing worker peak RSS.");
    return {
      wakes,
      warm,
      busyMs,
      peakRssKiB,
      proofMs: distribution(warm.map((v) => v.proofMs)),
      enclaveMs: distribution(warm.map((v) => v.enclaveMs)),
    };
  } finally {
    await stopQualificationHost(fleet);
  }
}
