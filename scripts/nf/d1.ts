import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { checkCloudflareAuth, requireProviderAuth } from "./auth.ts";
import { isValidStageName, loadConfig, validateDeploymentStage } from "./config.ts";
import { commandFailureDetail, findRepoRoot, printJson, runCapture, withLocalBinPath } from "./exec.ts";
import { loadManifest } from "./manifest.ts";
import { buildSstEnv } from "./secrets.ts";
import { readStageOutputs } from "./state.ts";

export const service = resolve(findRepoRoot(), "packages/service");
export const state = resolve(service, ".wrangler/state");
export const workerConfig = resolve(service, "wrangler.jsonc");

interface RemoteTarget {
  stage: string;
  d1Id: string;
  cfEnv: NodeJS.ProcessEnv;
}
type Target = { persistTo: string } | RemoteTarget;

export interface D1MigrateResult {
  ok: boolean;
  stage: string;
  d1Id?: string;
  output?: string;
  error?: string;
}

function wrangler(target: Target, operation: string[], args: string[] = []) {
  const local = "persistTo" in target;
  const config = local ? workerConfig : resolve(findRepoRoot(), ".tmp", `wrangler-d1-${randomUUID()}.json`);
  if (!local) {
    mkdirSync(resolve(findRepoRoot(), ".tmp"), { recursive: true });
    writeFileSync(config, JSON.stringify({
      name: `nanofetch-d1-${target.stage}`,
      compatibility_date: "2026-09-25",
      d1_databases: [{
        binding: "SERVICE_DB",
        database_name: `nanofetch-${target.stage}`,
        database_id: target.d1Id,
        migrations_dir: resolve(service, "migrations"),
      }],
    }), { flag: "wx" });
  }
  try {
    const env = withLocalBinPath(local ? process.env : target.cfEnv);
    env.WRANGLER_SEND_METRICS = "false";
    const location = local ? ["--local", "--persist-to", target.persistTo] : ["--remote"];
    const result = runCapture("wrangler", ["d1", ...operation, "SERVICE_DB", ...location, "--config", config, ...args], { env });
    if (!result.ok) {
      throw new Error(commandFailureDetail(result, [env.CLOUDFLARE_API_TOKEN ?? "", env.CLOUDFLARE_API_KEY ?? ""]));
    }
    return result.stdout.trim();
  } finally {
    if (!local) rmSync(config, { force: true });
  }
}

export function applyLocalD1Migrations(persistTo = state): void {
  wrangler({ persistTo }, ["migrations", "apply"]);
}

export function applyRemoteD1Migrations(target: RemoteTarget): D1MigrateResult {
  const { stage, d1Id } = target;
  try {
    const output = wrangler(target, ["migrations", "apply"]);
    return { ok: true, stage, d1Id, output };
  } catch (error) {
    return { ok: false, stage, d1Id, error: error instanceof Error ? error.message : "D1 migration failed." };
  }
}

function query(target: Target, sql: string): Record<string, unknown>[] {
  const [result] = JSON.parse(wrangler(target, ["execute"], ["--command", sql, "--json"]));
  if (!result?.success || !Array.isArray(result.results)) throw new Error("Invalid D1 response.");
  return result.results;
}

function sqlLiteral(value: string): string {
  if (value.includes("\0")) throw new Error("Invalid text value.");
  return `'${value.replaceAll("'", "''")}'`;
}

const help = {
  d1: `pnpm nf d1 migrate (--local | --stage <stage>)
pnpm nf d1 reset --local --yes

Stop the local Worker before a reset. Reset moves .wrangler/state to a backup
and applies the migrations to a new database.`,
  keys: `pnpm nf keys <create|list|revoke> (--local | --stage <stage>)

  create --label <name>      Save a new key in a private file under .tmp/keys.
  list                       Show key IDs, labels, hashes and revocation status.
  revoke --id <id>           Revoke a key by ID or use --key-hash <sha256>.`,
  feeds: `pnpm nf feeds <list|pause|resume> (--local | --stage <stage>)

  list                       Show tracked policies and their schedule status.
  pause <policy-hash>        Stop scheduled collection for a tracked policy.
  resume <policy-hash>       Resume scheduled collection for a tracked policy.`,
};

function argumentsFor(argv: readonly string[]) {
  return parseArgs({
    args: [...argv], allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" }, json: { type: "boolean" },
      local: { type: "boolean" }, stage: { type: "string" }, "d1-id": { type: "string" },
      config: { type: "string" }, yes: { type: "boolean" },
      label: { type: "string" }, id: { type: "string" }, "key-hash": { type: "string" },
      "policy-hash": { type: "string" },
    },
  });
}

type Options = ReturnType<typeof argumentsFor>["values"];

function migrate(target: Target, action: string, flags: Options) {
  if (action !== "migrate" && action !== "reset") throw new Error("Use d1 migrate or d1 reset.");
  if ("persistTo" in target) {
    let backup: string | undefined;
    if (action === "reset") {
      if (!flags.yes) throw new Error("Use d1 reset --local --yes to confirm the reset.");
      if (existsSync(state)) {
        backup = `${state}-backup-${Date.now()}`;
        renameSync(state, backup);
        if (!flags.json) console.log("Saved previous local state in", backup);
      }
    }
    applyLocalD1Migrations(target.persistTo);
    if (flags.json) printJson({ ok: true, local: true, backup });
    else console.log("Applied local D1 migrations.");
  } else {
    const result = applyRemoteD1Migrations(target);
    if (!result.ok) throw new Error(result.error);
    if (flags.json) printJson(result);
    else console.log(`Applied D1 migrations to stage ${target.stage}.`);
  }
}

function keys(target: Target, action: string, flags: Options, value?: string) {
  if (action === "create") {
    const label = flags.label ?? value ?? "operator-key";
    if (!label.trim() || /[\x00-\x1f\x7f]/.test(label)) throw new Error("Use a nonempty label without control characters.");
    const id = randomUUID();
    const rawKey = `nf_live_${randomBytes(32).toString("base64url")}`;
    const keyHash = createHash("sha256").update(rawKey).digest("hex");
    const dir = resolve(findRepoRoot(), ".tmp/keys");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const keyPath = resolve(dir, id);
    writeFileSync(keyPath, rawKey, { flag: "wx", mode: 0o600 });
    try {
      query(target, `INSERT INTO api_keys (id, label, key_hash, created_at_ms)
        VALUES (${sqlLiteral(id)}, ${sqlLiteral(label)}, ${sqlLiteral(keyHash)}, ${Date.now()})`);
    } catch (error) {
      rmSync(keyPath, { force: true });
      throw error;
    }
    if (flags.json) printJson({ ok: true, id, label, keyHash, keyPath });
    else console.log(`Created key ${id}. Saved the key in ${keyPath}.`);
  } else if (action === "list") {
    const rows = query(target, "SELECT id, label, key_hash, revoked, created_at_ms FROM api_keys ORDER BY created_at_ms DESC");
    if (flags.json) printJson({ ok: true, keys: rows });
    else console.table(rows);
  } else if (action === "revoke") {
    const id = flags.id ?? value;
    const hash = flags["key-hash"];
    if (id !== undefined && hash !== undefined) throw new Error("Specify either --id or --key-hash.");
    let where: string;
    if (id && /^[a-zA-Z0-9_-]{1,128}$/.test(id)) where = `id = ${sqlLiteral(id)}`;
    else if (hash && /^[a-fA-F0-9]{64}$/.test(hash)) where = `key_hash = ${sqlLiteral(hash.toLowerCase())}`;
    else throw new Error("Provide a valid --id or --key-hash.");
    const [row] = query(target, `UPDATE api_keys SET revoked = 1 WHERE ${where} RETURNING id, key_hash`);
    if (!row) throw new Error("Unknown API key.");
    if (flags.json) printJson({ ok: true, id: row.id, keyHash: row.key_hash, revoked: true });
    else console.log(`Revoked key ${row.id}.`);
  } else throw new Error("Use keys create, list or revoke.");
}

function feeds(target: Target, action: string, flags: Options, value?: string) {
  const { tracked } = loadConfig(flags.config).config;
  if (action === "list") {
    const paused = new Set(query(target, "SELECT policy_hash FROM paused_feeds").map(row => row.policy_hash));
    const rows = tracked.map(feed => ({ ...feed, paused: paused.has(feed.policyHash) }));
    if (flags.json) printJson({ ok: true, feeds: rows });
    else console.table(rows);
    return;
  }
  if (action !== "pause" && action !== "resume") throw new Error("Use feeds list, pause or resume.");
  const policyHash = flags["policy-hash"] ?? value;
  if (!policyHash || !tracked.some(feed => feed.policyHash === policyHash)) throw new Error("Unknown tracked policy hash.");
  const paused = action === "pause";
  query(target, paused
    ? `INSERT OR IGNORE INTO paused_feeds (policy_hash) VALUES (${sqlLiteral(policyHash)})`
    : `DELETE FROM paused_feeds WHERE policy_hash = ${sqlLiteral(policyHash)}`);
  if (flags.json) printJson({ ok: true, policyHash, paused });
  else console.log(`${paused ? "Paused" : "Resumed"} scheduled collection for ${policyHash}.`);
}

function runCommand(command: keyof typeof help, argv: readonly string[]): number {
  try {
    const { values: flags, positionals: [action, value, ...rest] } = argumentsFor(argv);
    if (flags.help || !action) {
      console.log(`${help[command]}

  --d1-id <uuid>    Override the remote database ID in the stage manifest.
  --config <path>   Use a different NanoFetch configuration file.
  --json            Write JSON output.`);
      return flags.help ? 0 : 1;
    }
    if (rest.length || (value !== undefined && (command === "d1" || action === "list"))) {
      throw new Error("Unexpected argument.");
    }
    if (flags.local) {
      if (flags.stage !== undefined || flags["d1-id"] !== undefined) throw new Error("Use --local without --stage or --d1-id.");
    } else if (!flags.stage || !isValidStageName(flags.stage) || action === "reset") {
      throw new Error(action === "reset" ? "Reset requires --local --yes." : "Specify --local or a valid --stage <stage>.");
    }
    let target: Target = { persistTo: state };
    if (!flags.local && flags.stage) {
      const { config } = loadConfig(flags.config);
      validateDeploymentStage(config, flags.stage, config.tier);
      if (config.deployment && flags["d1-id"]) throw new Error("Use the V1 database from the SST stage outputs.");
      if (config.deployment) {
        const auth = requireProviderAuth("hosted", { awsRegion: config.aws.region });
        if (!auth.ok) {
          const error = "Authenticate with AWS and Cloudflare to read the V1 database binding.";
          if (flags.json) printJson({ ok: false, error });
          else console.error(error);
          return 2;
        }
        const env = buildSstEnv(config, "hosted", auth.env);
        const outputs = readStageOutputs(flags.stage, env);
        if (outputs.stage !== flags.stage || outputs.variantId !== config.variant.id || !outputs.d1Id) {
          throw new Error("Missing or mismatched V1 database binding.");
        }
        target = { stage: flags.stage, d1Id: outputs.d1Id, cfEnv: env };
      } else {
        const auth = checkCloudflareAuth();
        if (!auth.ok) {
          if (flags.json) printJson({ ok: false, error: auth.error, remediation: auth.remediation });
          else console.error([auth.error, ...auth.remediation ?? []].join("\n"));
          return 2;
        }
        const d1Id = flags["d1-id"] ?? loadManifest(config.variant.id, flags.stage)?.d1Id;
        if (!d1Id) throw new Error("Provide --d1-id <uuid> or deploy the stage first.");
        target = { stage: flags.stage, d1Id, cfEnv: { ...process.env, ...auth.env } };
      }
    }
    if (command === "d1") migrate(target, action, flags);
    else if (command === "keys") keys(target, action, flags, value);
    else feeds(target, action, flags, value);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : "D1 operation failed.";
    if (argv.includes("--json")) printJson({ ok: false, error: message });
    else console.error(message);
    return 1;
  }
}

export const handleD1Command = (argv: readonly string[]) => runCommand("d1", argv);
export const handleKeysCommand = (argv: readonly string[]) => runCommand("keys", argv);
export const handleFeedsCommand = (argv: readonly string[]) => runCommand("feeds", argv);
