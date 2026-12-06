import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

export interface CommandResult {
  status: number;
  stdout: string;
  stderr: string;
  ok: boolean;
}

export interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string | boolean>;
}

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, "../..");

export function findRepoRoot(): string {
  if (existsSync(resolve(REPO_ROOT, "nanofetch.config.json"))) {
    return REPO_ROOT;
  }
  return process.cwd();
}

export function withLocalBinPath(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const root = findRepoRoot();
  const extraBins = [
    resolve(root, "node_modules/.bin"),
    resolve(root, "packages/service/node_modules/.bin"),
    resolve(root, "packages/tee/node_modules/.bin"),
  ];
  const currentPath = baseEnv["PATH"] ?? "";
  const parts = currentPath.split(":").filter(Boolean);
  const additions = extraBins.filter((dir) => existsSync(dir) && !parts.includes(dir));
  if (additions.length === 0) return { ...baseEnv };
  return {
    ...baseEnv,
    PATH: [...additions, ...parts].join(":"),
  };
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith("--")) {
      const body = token.slice(2);
      const eqIdx = body.indexOf("=");
      if (eqIdx !== -1) {
        flags.set(body.slice(0, eqIdx), body.slice(eqIdx + 1));
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          flags.set(body, next);
          i++;
        } else {
          flags.set(body, true);
        }
      }
      continue;
    }
    if (token === "-h") {
      flags.set("help", true);
      continue;
    }
    positionals.push(token);
  }

  return { positionals, flags };
}

export function flagString(flags: Map<string, string | boolean>, name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === "string" ? value : undefined;
}

export function flagBool(flags: Map<string, string | boolean>, name: string, fallback = false): boolean {
  const value = flags.get(name);
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const lower = value.toLowerCase();
    if (lower === "true" || lower === "1" || lower === "yes") return true;
    if (lower === "false" || lower === "0" || lower === "no") return false;
  }
  return fallback;
}

export function runCapture(
  cmd: string,
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; timeoutMs?: number } = {},
): CommandResult {
  const res = spawnSync(cmd, args, {
    cwd: options.cwd ?? findRepoRoot(),
    env: options.env ?? process.env,
    input: options.input,
    encoding: "utf8",
    timeout: options.timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
  });
  const status = res.status ?? (res.error ? 1 : 0);
  const stderr = res.error ? `${res.stderr ?? ""}\n${res.error.message}`.trim() : (res.stderr ?? "");
  return {
    status,
    stdout: res.stdout ?? "",
    stderr,
    ok: status === 0 && !res.error,
  };
}

export async function runStreaming(
  cmd: string,
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; silent?: boolean } = {},
): Promise<CommandResult> {
  return await new Promise((resolvePromise) => {
    const child = spawn(cmd, args, {
      cwd: options.cwd ?? findRepoRoot(),
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stdout += text;
      if (!options.silent) process.stdout.write(text);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stderr += text;
      if (!options.silent) process.stderr.write(text);
    });
    child.on("error", (err) => {
      resolvePromise({ status: 1, stdout, stderr: `${stderr}\n${err.message}`.trim(), ok: false });
    });
    child.on("close", (code) => {
      const status = code ?? 1;
      resolvePromise({ status, stdout, stderr, ok: status === 0 });
    });
  });
}

export function commandFailureDetail(result: CommandResult, secretValues: Iterable<string>): string {
  let detail = stripVTControlCharacters([result.stdout, result.stderr].filter(Boolean).join("\n")).trim();
  const secrets = new Set<string>();
  for (const value of secretValues) {
    if (!value || value === "unset") continue;
    secrets.add(value);
    secrets.add(JSON.stringify(value).slice(1, -1));
  }
  for (const secret of [...secrets].toSorted((a, b) => b.length - a.length)) {
    detail = detail.replaceAll(secret, "<REDACTED>");
  }
  const limit = 4_000;
  if (detail.length > limit) return `[Earlier output omitted]\n${detail.slice(-limit)}`;
  return detail || `Command exited with status ${result.status} and no output.`;
}

export function commandExists(cmd: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const res = spawnSync("which", [cmd], { env, encoding: "utf8" });
  return res.status === 0 && res.stdout.trim().length > 0;
}

export function printJson(payload: unknown): void {
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}
