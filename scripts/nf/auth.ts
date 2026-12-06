import type { DeploymentTier } from "./config.ts";
import { commandExists, runCapture, withLocalBinPath } from "./exec.ts";

export interface AwsAuthResult {
  ok: boolean;
  account?: string;
  arn?: string;
  region?: string;
  env?: Record<string, string>;
  error?: string;
  remediation?: string[];
}

export interface CloudflareAuthResult {
  ok: boolean;
  method?: "api-token" | "wrangler-oauth";
  accountId?: string;
  accountName?: string;
  email?: string;
  env?: Record<string, string>;
  error?: string;
  remediation?: string[];
}

export interface ProviderAuthBundle {
  ok: boolean;
  aws?: AwsAuthResult;
  cloudflare?: CloudflareAuthResult;
  env: NodeJS.ProcessEnv;
  errors: string[];
  remediation: string[];
}

const ACCOUNT_ID_RE = /\b([0-9a-f]{32})\b/i;

export function checkAwsAuth(options: { region?: string; baseEnv?: NodeJS.ProcessEnv } = {}): AwsAuthResult {
  const baseEnv = options.baseEnv ?? process.env;
  if (!commandExists("aws", baseEnv)) {
    return {
      ok: false,
      error: "AWS CLI ('aws') is not installed or not in PATH.",
      remediation: [
        "Install AWS CLI v2: https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html",
        "Authenticate with 'aws sso login' or 'aws configure'.",
      ],
    };
  }

  const identity = runCapture("aws", ["sts", "get-caller-identity", "--output", "json"], { env: baseEnv });
  if (!identity.ok) {
    return {
      ok: false,
      error: `AWS CLI is not authenticated: ${identity.stderr.trim() || "sts get-caller-identity failed"}`,
      remediation: [
        "Authenticate AWS CLI before deploying:",
        "  aws sso login   # (if using AWS IAM Identity Center / SSO)",
        "  # or",
        "  aws configure   # (or export AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY / AWS_REGION)",
        "Verify with: aws sts get-caller-identity",
      ],
    };
  }

  let account = "";
  let arn = "";
  try {
    const parsed = JSON.parse(identity.stdout) as { Account?: string; Arn?: string };
    account = parsed.Account ?? "";
    arn = parsed.Arn ?? "";
  } catch {
    return {
      ok: false,
      error: "Could not parse 'aws sts get-caller-identity' JSON output.",
      remediation: ["Run 'aws sts get-caller-identity --output json' to inspect your AWS CLI configuration."],
    };
  }

  let region = options.region?.trim() || baseEnv["AWS_REGION"]?.trim() || baseEnv["AWS_DEFAULT_REGION"]?.trim() || "";
  if (!region) {
    const regOut = runCapture("aws", ["configure", "get", "region"], { env: baseEnv });
    if (regOut.ok && regOut.stdout.trim()) {
      region = regOut.stdout.trim();
    }
  }
  if (!region) {
    return {
      ok: false,
      account,
      arn,
      error: "AWS region is not configured (AWS_REGION / aws configure get region).",
      remediation: ["Set AWS_REGION (e.g. export AWS_REGION=us-east-1) or run 'aws configure set region us-east-1'."],
    };
  }

  const exported = runCapture("aws", ["configure", "export-credentials", "--format", "process"], { env: baseEnv });
  const env: Record<string, string> = {
    AWS_REGION: region,
    AWS_DEFAULT_REGION: region,
    AWS_PAGER: "",
  };
  if (exported.ok) {
    try {
      const creds = JSON.parse(exported.stdout) as {
        AccessKeyId?: string;
        SecretAccessKey?: string;
        SessionToken?: string;
      };
      if (creds.AccessKeyId && creds.SecretAccessKey) {
        env["AWS_ACCESS_KEY_ID"] = creds.AccessKeyId;
        env["AWS_SECRET_ACCESS_KEY"] = creds.SecretAccessKey;
        if (creds.SessionToken) {
          env["AWS_SESSION_TOKEN"] = creds.SessionToken;
        }
      }
    } catch {
      // Fall back to existing env / default AWS SDK credential chain
    }
  }

  return { ok: true, account, arn, region, env };
}

function parseWranglerWhoami(output: string): { email?: string; accountId?: string; accountName?: string } {
  const emailMatch = /associated with the email\s+([^\s.,]+)/i.exec(output);
  const email = emailMatch?.[1];
  const lines = output.split(/\r?\n/);
  for (const line of lines) {
    if (!line.includes("│")) continue;
    const cells = line
      .split("│")
      .map((cell) => cell.trim())
      .filter(Boolean);
    if (cells.length >= 2 && ACCOUNT_ID_RE.test(cells[1]!)) {
      return { email, accountName: cells[0], accountId: ACCOUNT_ID_RE.exec(cells[1]!)?.[1] };
    }
  }
  const fallbackId = ACCOUNT_ID_RE.exec(output)?.[1];
  return { email, accountId: fallbackId };
}

export function checkCloudflareAuth(options: { baseEnv?: NodeJS.ProcessEnv } = {}): CloudflareAuthResult {
  const baseEnv = withLocalBinPath(options.baseEnv ?? process.env);
  if (!commandExists("wrangler", baseEnv)) {
    return {
      ok: false,
      error: "Wrangler CLI ('wrangler') is not installed or not in PATH.",
      remediation: [
        "Install Wrangler globally or run through pnpm (it is installed in packages/service):",
        "  pnpm add -g wrangler   # or ensure node_modules/.bin is on PATH",
        "Then authenticate with: wrangler login",
      ],
    };
  }

  const explicitToken = baseEnv["CLOUDFLARE_API_TOKEN"]?.trim();
  const explicitAccount =
    baseEnv["CLOUDFLARE_DEFAULT_ACCOUNT_ID"]?.trim() || baseEnv["CLOUDFLARE_ACCOUNT_ID"]?.trim() || "";

  // Verify Wrangler authentication using either explicit CLOUDFLARE_API_TOKEN or active `wrangler login` session.
  const whoami = runCapture("wrangler", ["whoami"], { env: baseEnv });
  const combined = `${whoami.stdout}\n${whoami.stderr}`;
  if (!whoami.ok || /not authenticated|run `wrangler login`/i.test(combined)) {
    return {
      ok: false,
      error: "Wrangler / Cloudflare is not authenticated.",
      remediation: [
        "Authenticate Wrangler before deploying:",
        "  wrangler login",
        "Or for headless/CI environments, export an API token with Workers Scripts, D1, R2, and Account Settings permissions:",
        "  export CLOUDFLARE_API_TOKEN=<your-cloudflare-api-token>",
        "  export CLOUDFLARE_DEFAULT_ACCOUNT_ID=<your-32-char-account-id>",
        "Verify with: wrangler whoami",
      ],
    };
  }

  const parsed = parseWranglerWhoami(combined);
  const accountId = explicitAccount || parsed.accountId;
  if (!accountId) {
    return {
      ok: false,
      email: parsed.email,
      error: "Authenticated with Wrangler, but could not determine Cloudflare Account ID.",
      remediation: [
        "Run 'wrangler whoami' to list your Cloudflare Account ID, then set:",
        "  export CLOUDFLARE_DEFAULT_ACCOUNT_ID=<32-char-account-id>",
      ],
    };
  }

  if (explicitToken) {
    return {
      ok: true,
      method: "api-token",
      accountId,
      accountName: parsed.accountName,
      email: parsed.email,
      env: {
        CLOUDFLARE_API_TOKEN: explicitToken,
        CLOUDFLARE_DEFAULT_ACCOUNT_ID: accountId,
        CLOUDFLARE_ACCOUNT_ID: accountId,
      },
    };
  }

  // Bridge active `wrangler login` OAuth token via `wrangler auth token --json` for SST's Cloudflare provider.
  const tokenRes = runCapture("wrangler", ["auth", "token", "--json"], { env: baseEnv });
  let bridgedToken = "";
  if (tokenRes.ok) {
    try {
      const tokenPayload = JSON.parse(tokenRes.stdout) as { token?: string; type?: string };
      if (typeof tokenPayload.token === "string" && tokenPayload.token.trim().length > 0) {
        bridgedToken = tokenPayload.token.trim();
      }
    } catch {
      const plain = tokenRes.stdout.trim();
      if (plain && !plain.includes(" ")) bridgedToken = plain;
    }
  }

  if (!bridgedToken) {
    return {
      ok: false,
      accountId,
      accountName: parsed.accountName,
      email: parsed.email,
      error:
        "Wrangler is logged in, but 'wrangler auth token --json' did not return a bridgeable token for SST's Cloudflare provider.",
      remediation: [
        "Either re-authenticate with 'wrangler login' (Wrangler 4.x), or create a Cloudflare API token with Workers Scripts / D1 / R2 Edit scopes and export:",
        "  export CLOUDFLARE_API_TOKEN=<your-cloudflare-api-token>",
        `  export CLOUDFLARE_DEFAULT_ACCOUNT_ID=${accountId}`,
      ],
    };
  }

  return {
    ok: true,
    method: "wrangler-oauth",
    accountId,
    accountName: parsed.accountName,
    email: parsed.email,
    env: {
      CLOUDFLARE_API_TOKEN: bridgedToken,
      CLOUDFLARE_DEFAULT_ACCOUNT_ID: accountId,
      CLOUDFLARE_ACCOUNT_ID: accountId,
    },
  };
}

export function requireProviderAuth(
  tier: DeploymentTier,
  options: { awsRegion?: string; baseEnv?: NodeJS.ProcessEnv } = {},
): ProviderAuthBundle {
  const baseEnv = options.baseEnv ?? process.env;
  const mergedEnv: NodeJS.ProcessEnv = { ...baseEnv };
  const errors: string[] = [];
  const remediation: string[] = [];

  if (tier === "sandbox") {
    return { ok: true, env: mergedEnv, errors, remediation };
  }

  const aws = checkAwsAuth({ region: options.awsRegion, baseEnv });
  if (!aws.ok) {
    if (aws.error) errors.push(aws.error);
    if (aws.remediation) remediation.push(...aws.remediation);
  } else if (aws.env) {
    Object.assign(mergedEnv, aws.env);
  }

  let cloudflare: CloudflareAuthResult | undefined;
  if (tier === "hosted") {
    cloudflare = checkCloudflareAuth({ baseEnv });
    if (!cloudflare.ok) {
      if (cloudflare.error) errors.push(cloudflare.error);
      if (cloudflare.remediation) remediation.push(...cloudflare.remediation);
    } else if (cloudflare.env) {
      Object.assign(mergedEnv, cloudflare.env);
    }
  }

  return {
    ok: errors.length === 0,
    aws,
    cloudflare,
    env: mergedEnv,
    errors,
    remediation,
  };
}
