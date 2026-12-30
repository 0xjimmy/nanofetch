import { loadConfig, requireDeployment, type DeploymentTier, type NanoFetchConfig } from "./config.ts";
import { flagBool, flagString, parseArgs, printJson } from "./exec.ts";

// Reference hourly prices in USD. The default host uses the dated Spot quote below.
const EC2_HOURLY_USD: Record<string, number> = {
  "c8a.4xlarge": 0.2564, // Spot, us-east-1c, 2026-12-06 03:00 UTC.
  "c8a.2xlarge": 0.15, // Spot reference.
  "c6i.xlarge": 0.17,
  "c6i.2xlarge": 0.34,
  "c6i.4xlarge": 0.68,
  "c6i.8xlarge": 1.36,
  "m6i.2xlarge": 0.384,
  "c7i.2xlarge": 0.15, // Spot reference.
};

export interface CostLineItem {
  resource: string;
  idleMonthlyUsd: number;
  activeHourlyUsd: number;
  notes: string;
}

export interface CostEstimate {
  tier: DeploymentTier;
  instanceType: string;
  fleetEnabled: boolean;
  activeHoursPerDay: number;
  idleMonthlyUsd: number;
  activeHourlyUsd: number;
  projectedMonthlyUsd: number;
  currency: "USD";
  lineItems: CostLineItem[];
}

export function estimateCost(input: {
  tier: DeploymentTier;
  instanceType: string;
  fleetEnabled: boolean;
  activeHoursPerDay: number;
  verifierMode: "aws-lambda" | "external";
}): CostEstimate {
  if (input.tier === "sandbox") {
    return {
      tier: "sandbox",
      instanceType: "local",
      fleetEnabled: false,
      activeHoursPerDay: input.activeHoursPerDay,
      idleMonthlyUsd: 0,
      activeHourlyUsd: 0,
      projectedMonthlyUsd: 0,
      currency: "USD",
      lineItems: [
        {
          resource: "Local Sandbox Gateway + UI",
          idleMonthlyUsd: 0,
          activeHourlyUsd: 0,
          notes: "Runs locally with Node 24 + in-memory store; zero cloud accounts required.",
        },
      ],
    };
  }

  const ec2Hourly = EC2_HOURLY_USD[input.instanceType] ?? 0.34;
  const ebsMonthly = 2.4; // 30 GB gp3 @ $0.08/GB-mo
  const s3Monthly = 0.05; // < 2 GB artifacts

  const lineItems: CostLineItem[] = [
    {
      resource: `AWS Nitro EC2 (${input.instanceType})`,
      idleMonthlyUsd: input.fleetEnabled ? 0 : Number((ec2Hourly * 730).toFixed(2)),
      activeHourlyUsd: ec2Hourly,
      notes: input.fleetEnabled
        ? "Stopped automatically after idleSeconds via NitroFleet DO ($0/hr idle)."
        : "Always-on EC2 instance (fleet auto-stop disabled).",
    },
    {
      resource: "AWS EBS Root Volume (30 GB gp3, encrypted)",
      idleMonthlyUsd: ebsMonthly,
      activeHourlyUsd: 0,
      notes: "Persists enclave EIF + proof release while EC2 is stopped.",
    },
    {
      resource: "AWS S3 Artifact Bucket",
      idleMonthlyUsd: s3Monthly,
      activeHourlyUsd: 0,
      notes: "Stores policies, CA bundle, tee-src.tar.gz, and proof release tarball.",
    },
    {
      resource: "AWS NitroProverProxy (VPC Streaming Lambda)",
      idleMonthlyUsd: 0,
      activeHourlyUsd: 0.002,
      notes: "Pay-per-request VPC Lambda Function URL ($0/mo idle; replaces Cloudflare Tunnel & NAT Gateway).",
    },
    {
      resource:
        input.verifierMode === "aws-lambda"
          ? "AWS NitroProofVerifier (Stateless proof Lambda)"
          : "External Verifier Service",
      idleMonthlyUsd: 0,
      activeHourlyUsd: input.verifierMode === "aws-lambda" ? 0.004 : 0,
      notes:
        input.verifierMode === "aws-lambda"
          ? "1769 MB Lambda invoked only during observation verification ($0/mo idle)."
          : "Operator-managed external verifier URL.",
    },
  ];

  if (input.fleetEnabled) {
    lineItems.push({
      resource: "AWS NitroFleetControl Lambda",
      idleMonthlyUsd: 0,
      activeHourlyUsd: 0,
      notes: "EC2 Start/Stop/Describe helper (well within AWS Lambda free tier).",
    });
  }

  if (input.tier === "hosted") {
    lineItems.push(
      {
        resource: "Cloudflare Workers + Static Assets + NitroFleet DO",
        idleMonthlyUsd: 5.0,
        activeHourlyUsd: 0,
        notes: "Cloudflare Workers Paid plan ($5/mo base) required for SQLite Durable Objects; $0 idle beyond base plan.",
      },
      {
        resource: "Cloudflare D1 + R2 Evidence Archive",
        idleMonthlyUsd: 0,
        activeHourlyUsd: 0,
        notes: "Within Cloudflare free quotas for typical self-hosted volumes (5 GB D1 / 10 GB R2).",
      },
    );
  }

  const idleMonthlyUsd = Number(lineItems.reduce((sum, item) => sum + item.idleMonthlyUsd, 0).toFixed(2));
  const activeHourlyUsd = Number(lineItems.reduce((sum, item) => sum + item.activeHourlyUsd, 0).toFixed(3));
  const projectedMonthlyUsd = Number(
    (
      idleMonthlyUsd +
      (input.fleetEnabled ? activeHourlyUsd * input.activeHoursPerDay * 30 : 0)
    ).toFixed(2),
  );

  return {
    tier: input.tier,
    instanceType: input.instanceType,
    fleetEnabled: input.fleetEnabled,
    activeHoursPerDay: input.activeHoursPerDay,
    idleMonthlyUsd,
    activeHourlyUsd,
    projectedMonthlyUsd,
    currency: "USD",
    lineItems,
  };
}

// Use the operator's rates and measured billable time. The beta rate table has no split prover.
export function fleetCost(config: NanoFetchConfig, flags: Map<string, string | boolean>) {
  const { collector, prover, renewBeforeSeconds } = requireDeployment(config);
  function input(name: string, max = Number.MAX_SAFE_INTEGER) {
    const text = flagString(flags, name) ?? "";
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

export async function handleCostCommand(argv: readonly string[]): Promise<number> {
  const { flags } = parseArgs(argv);
  if (flagBool(flags, "help")) {
    console.log(`Usage: pnpm nf cost [options]

Options:
  --collector-usd-hour <rate>         V1 collector hourly rate
  --prover-usd-hour <rate>            V1 primary prover hourly rate
  --prover-seconds <seconds>          Measured billable seconds per registration
  --fallback-usd-hour <rate>          V1 On-Demand fallback hourly rate when enabled
  --fallback-seconds <seconds>        Measured extra billable seconds per fallback
  --tier <sandbox|prover-only|hosted>  Deployment tier (defaults to nanofetch.config.json)
  --instance-type <type>               EC2 instance type override (default: c8a.4xlarge)
  --active-hours-per-day <n>           Expected active proving hours per day (default: 1)
  --no-fleet                           Estimate always-on EC2 (fleet auto-stop disabled)
  --config <path>                      Alternate nanofetch.config.json path
  --json                               Emit machine-readable JSON output`);
    return 0;
  }

  const { config } = loadConfig(flagString(flags, "config"));
  if (config.deployment) {
    printJson(fleetCost(config, flags));
    return 0;
  }
  const tier = (flagString(flags, "tier") ?? config.tier) as DeploymentTier;
  if (tier !== "sandbox" && tier !== "prover-only" && tier !== "hosted") {
    console.error(`Invalid tier '${tier}'. Expected sandbox, prover-only, or hosted.`);
    return 1;
  }
  const instanceType = flagString(flags, "instance-type") ?? config.aws.instanceType;
  const fleetEnabled = flagBool(flags, "no-fleet") ? false : config.aws.fleet.enabled;
  const activeHours = Number(flagString(flags, "active-hours-per-day") ?? "1");
  const activeHoursPerDay = Number.isFinite(activeHours) && activeHours >= 0 ? activeHours : 1;

  const estimate = estimateCost({
    tier,
    instanceType,
    fleetEnabled,
    activeHoursPerDay,
    verifierMode: config.aws.verifier.mode,
  });

  if (flagBool(flags, "json")) {
    printJson(estimate);
    return 0;
  }

  console.log(`NanoFetch Cost Estimate (${estimate.tier} | ${estimate.instanceType} | fleet=${estimate.fleetEnabled ? "on" : "off"})`);
  console.log(`  Idle monthly:      $${estimate.idleMonthlyUsd.toFixed(2)} / mo`);
  console.log(`  Active proving:    $${estimate.activeHourlyUsd.toFixed(3)} / hr`);
  console.log(`  Projected (${estimate.activeHoursPerDay}h/day): $${estimate.projectedMonthlyUsd.toFixed(2)} / mo\n`);
  for (const item of estimate.lineItems) {
    console.log(`  - ${item.resource}: $${item.idleMonthlyUsd.toFixed(2)}/mo idle, $${item.activeHourlyUsd.toFixed(3)}/hr active`);
    console.log(`    ${item.notes}`);
  }
  return 0;
}
