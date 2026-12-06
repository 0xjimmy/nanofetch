import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { checkCloudflareAuth } from "./auth.ts";
import { isValidStageName, loadConfig } from "./config.ts";
import { findRepoRoot, flagBool, flagString, parseArgs, printJson, runCapture, withLocalBinPath } from "./exec.ts";
import { loadManifest } from "./manifest.ts";

export interface D1MigrateResult {
  ok: boolean;
  stage: string;
  d1Id?: string;
  output?: string;
  error?: string;
}

function writeTempWranglerConfig(stage: string, d1Id: string): string {
  const root = findRepoRoot();
  const dir = resolve(root, ".tmp");
  mkdirSync(dir, { recursive: true });
  const cfgPath = resolve(dir, `wrangler-d1-${stage}.json`);
  const payload = {
    name: `nanofetch-d1-${stage}`,
    compatibility_date: "2026-12-01",
    d1_databases: [
      {
        binding: "DB",
        database_name: `nanofetch-${stage}`,
        database_id: d1Id,
        migrations_dir: resolve(root, "packages/service/migrations"),
      },
    ],
  };
  writeFileSync(cfgPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return cfgPath;
}

export function applyRemoteD1Migrations(options: {
  stage: string;
  d1Id: string;
  cfEnv: NodeJS.ProcessEnv;
}): D1MigrateResult {
  const cfgPath = writeTempWranglerConfig(options.stage, options.d1Id);
  try {
    const res = runCapture(
      "wrangler",
      ["d1", "migrations", "apply", `nanofetch-${options.stage}`, "--remote", "--config", cfgPath],
      { env: withLocalBinPath(options.cfEnv) },
    );
    if (!res.ok) {
      return {
        ok: false,
        stage: options.stage,
        d1Id: options.d1Id,
        error: res.stderr.trim() || res.stdout.trim() || "wrangler d1 migrations apply failed",
      };
    }
    return {
      ok: true,
      stage: options.stage,
      d1Id: options.d1Id,
      output: res.stdout.trim(),
    };
  } finally {
    rmSync(cfgPath, { force: true });
  }
}

function sqlLiteral(val: string): string {
  return `'${val.replace(/'/g, "''")}'`;
}

export async function handleD1Command(argv: readonly string[]): Promise<number> {
  const { positionals, flags } = parseArgs(argv);
  const sub = positionals[0];
  const asJson = flagBool(flags, "json");

  if (flagBool(flags, "help") || sub !== "migrate") {
    console.log(`Usage: pnpm nf d1 migrate --stage <stage> [--d1-id <uuid>] [--json]`);
    return flagBool(flags, "help") ? 0 : 1;
  }

  const stage = flagString(flags, "stage") ?? "";
  if (!stage || !isValidStageName(stage)) {
    console.error("Provide a valid --stage <name>.");
    return 1;
  }

  const cfAuth = checkCloudflareAuth();
  if (!cfAuth.ok) {
    if (asJson) printJson({ ok: false, error: cfAuth.error, remediation: cfAuth.remediation });
    else {
      console.error(cfAuth.error);
      if (cfAuth.remediation) console.error(cfAuth.remediation.join("\n"));
    }
    return 2;
  }

  const { config } = loadConfig(flagString(flags, "config"));
  const manifest = loadManifest(config.variant.id, stage);
  const d1Id = flagString(flags, "d1-id") ?? manifest?.d1Id;
  if (!d1Id) {
    const msg = `Could not determine D1 database ID for stage '${stage}'. Pass --d1-id <uuid> or deploy the stage first.`;
    if (asJson) printJson({ ok: false, error: msg });
    else console.error(msg);
    return 1;
  }

  const res = applyRemoteD1Migrations({ stage, d1Id, cfEnv: { ...process.env, ...cfAuth.env } });
  if (asJson) {
    printJson(res);
  } else if (res.ok) {
    console.log(`D1 migrations applied to ${d1Id} (stage ${stage}).`);
  } else {
    console.error(`D1 migration failed: ${res.error}`);
  }
  return res.ok ? 0 : 1;
}

export async function handleKeysCommand(argv: readonly string[]): Promise<number> {
  const { positionals, flags } = parseArgs(argv);
  const sub = positionals[0];
  const asJson = flagBool(flags, "json");

  if (flagBool(flags, "help") || !sub || !["create", "list", "revoke"].includes(sub)) {
    console.log(`Usage: pnpm nf keys <create|list|revoke> --stage <stage> [options]

Subcommands:
  create --stage <stage> --label <name> [--quota <n>]   Create a hashed API key in remote D1 (prints raw key once)
  list   --stage <stage>                                List API keys in remote D1
  revoke --stage <stage> --key-hash <sha256>            Disable an API key by its SHA-256 key_hash in remote D1

Options:
  --d1-id <uuid>     Override Cloudflare D1 database ID (defaults to stage manifest)
  --config <path>    Alternate nanofetch.config.json path
  --json             Emit machine-readable JSON output`);
    return flagBool(flags, "help") ? 0 : 1;
  }

  const stage = flagString(flags, "stage") ?? "";
  if (!stage || !isValidStageName(stage)) {
    console.error("Provide a valid --stage <name>.");
    return 1;
  }

  const cfAuth = checkCloudflareAuth();
  if (!cfAuth.ok) {
    if (asJson) printJson({ ok: false, error: cfAuth.error, remediation: cfAuth.remediation });
    else {
      console.error(cfAuth.error);
      if (cfAuth.remediation) console.error(cfAuth.remediation.join("\n"));
    }
    return 2;
  }

  const { config } = loadConfig(flagString(flags, "config"));
  const manifest = loadManifest(config.variant.id, stage);
  const d1Id = flagString(flags, "d1-id") ?? manifest?.d1Id;
  if (!d1Id) {
    const msg = `Could not determine D1 database ID for stage '${stage}'. Pass --d1-id <uuid>.`;
    if (asJson) printJson({ ok: false, error: msg });
    else console.error(msg);
    return 1;
  }

  const cfgPath = writeTempWranglerConfig(stage, d1Id);
  const env = withLocalBinPath({ ...process.env, ...cfAuth.env });

  try {
    if (sub === "create") {
      const label = flagString(flags, "label") ?? "operator-key";
      const quotaRaw = flagString(flags, "quota");
      const quota = quotaRaw ? Number(quotaRaw) : 1000;
      if (!Number.isInteger(quota) || quota < 1) {
        console.error("--quota must be a positive integer");
        return 1;
      }
      const rawKey = `nf_live_${randomBytes(24).toString("base64url")}`;
      const hash = createHash("sha256").update(rawKey).digest("hex");
      const nowMs = Date.now();
      const sql = `INSERT INTO api_keys (key_hash, label, quota_limit, quota_used, disabled, created_at_ms) VALUES (${sqlLiteral(hash)}, ${sqlLiteral(label)}, ${quota}, 0, 0, ${nowMs});`;

      const res = runCapture(
        "wrangler",
        ["d1", "execute", `nanofetch-${stage}`, "--remote", "--config", cfgPath, "--command", sql, "--json"],
        { env },
      );
      if (!res.ok) {
        if (asJson) printJson({ ok: false, error: res.stderr.trim() || res.stdout.trim() });
        else console.error(res.stderr || res.stdout);
        return 1;
      }
      if (asJson) {
        printJson({ ok: true, keyHash: hash, label, quotaLimit: quota, rawKey });
      } else {
        console.log(`Created API key '${label}' (key_hash=${hash})`);
        console.log(`Save this raw key now — it is stored hashed and cannot be recovered:`);
        console.log(`  ${rawKey}`);
      }
      return 0;
    }

    if (sub === "list") {
      const sql = `SELECT key_hash, label, quota_limit, quota_used, disabled, created_at_ms FROM api_keys ORDER BY created_at_ms DESC;`;
      const res = runCapture(
        "wrangler",
        ["d1", "execute", `nanofetch-${stage}`, "--remote", "--config", cfgPath, "--command", sql, "--json"],
        { env },
      );
      if (!res.ok) {
        if (asJson) printJson({ ok: false, error: res.stderr.trim() || res.stdout.trim() });
        else console.error(res.stderr || res.stdout);
        return 1;
      }
      const parsed = JSON.parse(res.stdout) as Array<{ results?: Array<Record<string, unknown>> }>;
      const rows = parsed[0]?.results ?? [];
      if (asJson) {
        printJson({ ok: true, keys: rows });
      } else if (rows.length === 0) {
        console.log("No API keys found.");
      } else {
        for (const r of rows) {
          console.log(
            `  ${String(r["key_hash"])}  label=${String(r["label"])}  used=${String(r["quota_used"])}/${String(r["quota_limit"])}  active=${r["disabled"] === 0 ? "yes" : "no"}`,
          );
        }
      }
      return 0;
    }

    // revoke
    const keyHash = flagString(flags, "key-hash") ?? flagString(flags, "id");
    if (!keyHash) {
      console.error("Provide --key-hash <sha256> to revoke.");
      return 1;
    }
    const sql = `UPDATE api_keys SET disabled = 1 WHERE key_hash = ${sqlLiteral(keyHash)};`;
    const res = runCapture(
      "wrangler",
      ["d1", "execute", `nanofetch-${stage}`, "--remote", "--config", cfgPath, "--command", sql, "--json"],
      { env },
    );
    if (!res.ok) {
      if (asJson) printJson({ ok: false, error: res.stderr.trim() || res.stdout.trim() });
      else console.error(res.stderr || res.stdout);
      return 1;
    }
    if (asJson) printJson({ ok: true, keyHash, revoked: true });
    else console.log(`Revoked API key ${keyHash}.`);
    return 0;
  } finally {
    rmSync(cfgPath, { force: true });
  }
}
