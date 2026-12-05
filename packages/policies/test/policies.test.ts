import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { rootCertificates } from "node:tls";
import { expect, it, vi } from "vitest";
import { readPolicy, validatePolicy } from "../scripts/policy.ts";
import { fetchCaBundle } from "../scripts/ca.ts";

const scripts = resolve(import.meta.dirname, "../scripts");
const example = resolve(import.meta.dirname, "../feeds/binance-futures-btcusdt-mark.json");

function run(script: string, cwd: string, file?: string) {
  const args = [join(scripts, script + ".ts")];
  if (file) args.push(file);
  return spawnSync(process.execPath, args, { cwd, encoding: "utf8" });
}

function generateAndVerify(): void {
  const dir = mkdtempSync(join(tmpdir(), "nanofetch-policy-"));
  try {
    const raw = readFileSync(example, "utf8");
    const path = join(dir, "draft.json");
    const draft = JSON.parse(raw);
    draft.name = "different-mark";
    writeFileSync(path, JSON.stringify(draft));
    expect(run("verify", dir, path).status).toBe(1);
    const result = run("generate", dir, path);
    expect(result.status).toBe(0);
    expect(run("generate", dir, path).stdout).toBe(result.stdout);
    expect(JSON.parse(result.stdout).feedId).toBe(createHash("sha256")
      .update("nanofetch:feed-id:v1different-mark").digest("hex"));
    writeFileSync(path, result.stdout);
    expect(run("verify", dir, path).status).toBe(0);
    const verified = run("verify", dir, example);
    expect(verified.stdout.trim()).toBe("binance-futures-btcusdt-mark fe8a0a6c833c01b3fdc11ddefbe13d824ff604d6e82f83afd85338e71e2c8b72");
    expect(run("verify", dir).status).toBe(0);
    expect(readdirSync(dir)).toEqual(["draft.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function rejectInvalid(): void {
  const dir = mkdtempSync(join(tmpdir(), "nanofetch-policy-"));
  try {
    const raw = readFileSync(example, "utf8");
    const path = join(dir, "invalid.json");
    function verifyFile(): void {
      validatePolicy(readPolicy(path));
    }
    for (const invalid of [
      raw.replace('"version":', '"version": 2, "version":'),
      raw.replace('"version":', '"params": {}, "version":'),
      raw.replace('"version": 1', '"version": 1e0'),
      raw.replace('?symbol=BTCUSDT', '?symbol={symbol}'),
      raw.replace('$.markPrice', '$price'),
      raw.replace('"u128"', '"float"'),
      raw.replace('"method":', '"headers":{"Host":"example.com"}, "method":'),
      raw.replace('"method":', '"tlsGroup":"unsupported", "method":'),
      raw.replace('"version":', '"description":"\\ud800", "version":'),
      raw.replace('"name": "markPrice"', '"name": "symbol"'),
    ]) {
      writeFileSync(path, invalid);
      expect(verifyFile).toThrow();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function verifyCA(): Promise<void> {
  const pem = rootCertificates[0]! + "\n";
  const sha = createHash("sha256").update(pem).digest("hex");
  let checksum = sha;
  let body = pem;
  const requests: string[] = [];
  async function download(input: string): Promise<Response> {
    requests.push(input);
    if (input.endsWith(".html")) return new Response('<a href="/ca/cacert-2026-12-03.pem">latest</a>');
    if (input.endsWith(".sha256")) return new Response(checksum);
    return new Response(body);
  }
  vi.stubGlobal("fetch", download);
  try {
    for (const date of ["latest", "2026-12-03"]) {
      const bundle = await fetchCaBundle(date);
      expect(bundle.date).toBe("2026-12-03");
      expect(bundle.sha256).toBe(sha);
      expect(Buffer.from(bundle.pem).toString()).toBe(pem);
    }
    expect(requests).toHaveLength(5);
    checksum = "0".repeat(64);
    await expect(fetchCaBundle("2026-12-03")).rejects.toThrow(/checksum mismatch/);
    body = "invalid PEM";
    checksum = createHash("sha256").update(body).digest("hex");
    await expect(fetchCaBundle("2026-12-03")).rejects.toThrow(/Invalid PEM/);
    await expect(fetchCaBundle("2026-02-30")).rejects.toThrow(/calendar date/);
  } finally {
    vi.unstubAllGlobals();
  }
}

it("generates and verifies fixed policies without writing files", generateAndVerify, 30_000);
it("rejects invalid policy files", rejectInvalid);
it("fetches and validates the exact CA bytes on each call", verifyCA);
