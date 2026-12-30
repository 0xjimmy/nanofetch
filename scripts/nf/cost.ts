import { parseArgs } from "node:util";
import { loadConfig, requireDeployment, type NanoFetchConfig } from "./config.ts";
import { printJson } from "./exec.ts";

export function fleetCost(config: NanoFetchConfig, flags: Map<string, string | boolean>) {
  const { collector, prover, renewBeforeSeconds } = requireDeployment(config);
  function input(name: string, max = Number.MAX_SAFE_INTEGER) {
    const text = String(flags.get(name) ?? "");
    const value = Number(text);
    if (!/^\d+(?:\.\d+)?$/.test(text) || !Number.isFinite(value) || value <= 0 || value > max) {
      throw new Error("Supply a positive --" + name + " for the V1 estimate.");
    }
    return value;
  }
  const hours = 30 * 24;
  const cycle = collector.sessionTtlSeconds - renewBeforeSeconds;
  const registrations = Math.ceil(hours * 3600 / cycle);
  const collectorUsd = input("collector-usd-hour") * hours;
  const proverUsd = input("prover-usd-hour") * input("prover-seconds", cycle) * registrations / 3600;
  const fallback = prover.market === "spot" && prover.onDemandFallback;
  const extraUsd = fallback ? input("fallback-usd-hour") * input("fallback-seconds", cycle) * registrations / 3600 : 0;
  const cents = (x: number) => Number(x.toFixed(2));
  return {
    currency: "USD", days: 30, registrations, collector: config.aws.instanceType, prover: prover.instanceType,
    collectorUsd: cents(collectorUsd), proverUsd: cents(proverUsd), computeUsd: cents(collectorUsd + proverUsd),
    ...(fallback && { computeWithFallbackEveryCycleUsd: cents(collectorUsd + proverUsd + extraUsd) }),
    scope: "EC2 compute only. Assumes continuous service and no restarts. Add storage, networking, cloud services and registry fees.",
  };
}

export async function handleCostCommand(argv: string[]): Promise<number> {
  const { values } = parseArgs({ args: argv, options: {
    "collector-usd-hour": { type: "string" }, "prover-usd-hour": { type: "string" },
    "prover-seconds": { type: "string" }, "fallback-usd-hour": { type: "string" },
    "fallback-seconds": { type: "string" }, config: { type: "string" },
    json: { type: "boolean" }, help: { type: "boolean", short: "h" },
  } });
  if (values.help) {
    console.log(`Usage: pnpm nf cost [options]

Options:
  --collector-usd-hour <rate>         V1 collector hourly rate
  --prover-usd-hour <rate>            V1 primary prover hourly rate
  --prover-seconds <seconds>          Measured billable seconds per registration
  --fallback-usd-hour <rate>          V1 On-Demand fallback hourly rate when enabled
  --fallback-seconds <seconds>        Measured extra billable seconds per fallback
  --config <path>                      Alternate nanofetch.config.json path
  --json                               Emit machine-readable JSON output`);
    return 0;
  }

  const { config } = loadConfig(values.config);
  printJson(fleetCost(config, new Map(Object.entries(values))));
  return 0;
}
