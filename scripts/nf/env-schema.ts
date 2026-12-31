import type { NanoFetchConfig } from "./config.ts";

interface Setting {
  name: string;
  description: string;
  example?: string;
}
interface StageSecret extends Setting {
  sstSecretName: string;
  autoGenerate?: "hex32";
}

const worker: StageSecret[] = [
  { name: "MPP_SECRET_KEY", sstSecretName: "MppSecretKey", autoGenerate: "hex32", description: "Sign MPP payment challenges." },
  { name: "AUTH_SECRET", sstSecretName: "AuthSecret", autoGenerate: "hex32", description: "Protect Auth.js sessions." },
  { name: "AUTH_RESEND_KEY", sstSecretName: "AuthResendKey", description: "Set this key if gateway.admin.emailDelivery is resend." },
];
const pool: StageSecret[] = [
  { name: "PROVER_TOKEN", sstSecretName: "ProverToken", autoGenerate: "hex32", description: "Authenticate requests to the collector." },
  { name: "FLEET_CONTROL_TOKEN", sstSecretName: "FleetControlToken", autoGenerate: "hex32", description: "Authenticate requests to the fleet Lambda." },
  { name: "NANOFETCH_POOL_SECRET", sstSecretName: "VerifierToken", autoGenerate: "hex32", description: "Derive separate prover and ticket keys for the stage." },
];

export function stageSecrets(cfg: NanoFetchConfig): readonly StageSecret[] {
  return cfg.deployment ? [...worker, ...pool] : worker;
}

const settings: Setting[] = [
  { name: "NANOFETCH_CONFIG", example: "nanofetch.config.json", description: "Path to the configuration file." },
  { name: "AWS_REGION", example: "us-east-2", description: "Use the same region as aws.region for SST state." },
  { name: "AWS_PROFILE", description: "AWS CLI profile for local access." },
  { name: "AWS_RUNTIME_PERMISSIONS_BOUNDARY", description: "Optional IAM permissions boundary ARN for stage roles." },
  { name: "CLOUDFLARE_API_TOKEN", description: "Use a Cloudflare API token in CI or wrangler login locally." },
  { name: "CLOUDFLARE_DEFAULT_ACCOUNT_ID", description: "Cloudflare account ID for CI." },
  { name: "ADMIN_EMAILS", description: "Separate approved administrator addresses with commas." },
  { name: "AUTH_EMAIL_FROM", description: "Use a verified sender address." },
  { name: "NANOFETCH_DOMAIN", description: "Optional hostname for a Worker deployment without Nitro." },
  { name: "MPP_RECIPIENT", description: "Payment recipient address for MPP and x402." },
  { name: "MPP_REALM", description: "MPP challenge realm." },
  { name: "X402_FACILITATOR_URL", description: "Facilitator URL for x402 payments." },
  { name: "PAYMENT_RPC_URL", description: "JSON-RPC endpoint for settlement checks." },
  { name: "CORS_ORIGINS", description: "Separate allowed API origins with commas." },
];

export function redactValue(value: string | undefined): string {
  if (!value) return "<unset>";
  return value.length <= 8 ? "***" : `*** (len=${value.length})`;
}

export function renderEnvExample(): string {
  const lines = ["# NanoFetch deployment settings", "# Keep credentials out of Git.", ""];
  for (const setting of settings) lines.push("# " + setting.description, `# ${setting.name}=${setting.example ?? ""}`, "");
  lines.push("# Run pnpm nf secrets ensure --stage <stage> to generate missing stage secrets.");
  for (const secret of [...worker, ...pool]) {
    lines.push(`# ${secret.sstSecretName}  ${secret.description}`, `# ${secret.name}=`, "");
  }
  return lines.join("\n");
}
