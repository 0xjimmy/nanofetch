import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { findRepoRoot, flagBool, flagString, parseArgs, printJson, withLocalBinPath } from "./exec.ts";

async function findFreePort(): Promise<number> {
  return await new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 8787;
      srv.close(() => resolvePort(port));
    });
  });
}

async function waitForHealth(
  baseUrl: string,
  childExited: () => number | null,
  timeoutMs = 35_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    const code = childExited();
    if (code !== null) {
      throw new Error(`Sandbox server exited early with code ${code}`);
    }
    try {
      const res = await fetch(`${baseUrl}/v1/health`);
      if (res.ok) {
        return (await res.json()) as Record<string, unknown>;
      }
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Sandbox server did not become healthy at ${baseUrl}/v1/health (${lastError})`);
}

function mergeCookies(jar: Map<string, string>, headers: Headers): void {
  const getSetCookie = (headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
  const setCookies = typeof getSetCookie === "function" ? getSetCookie.call(headers) : [];
  for (const raw of setCookies) {
    const first = raw.split(";")[0]?.trim() ?? "";
    const eq = first.indexOf("=");
    if (eq > 0) {
      jar.set(first.slice(0, eq), first.slice(eq + 1));
    }
  }
}

function cookieHeader(jar: Map<string, string>): string {
  return Array.from(jar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

export async function runSandboxSmokeTest(): Promise<{ ok: boolean; checks: string[]; errors: string[] }> {
  const root = findRepoRoot();
  const port = await findFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const adminEmail = "sandbox-smoke@nanofetch.local";
  const checks: string[] = [];
  const errors: string[] = [];

  // Supply a deterministic upstream price only to the smoke server.
  const upstream = `const original = globalThis.fetch;
    globalThis.fetch = (url, init) =>
      String(url) === "https://api.binance.com/api/v3/ticker/bookTicker?symbol=BTCUSDT"
        ? Promise.resolve(Response.json({ symbol: "BTCUSDT", bidPrice: "123.45" }))
        : original(url, init);`;
  const child = spawn(
    process.execPath,
    ["--import", "data:text/javascript," + encodeURIComponent(upstream), resolve(root, "packages/service/src/dev.ts"), "--sandbox"],
    {
      cwd: resolve(root, "packages/service"),
      env: withLocalBinPath({
        ...process.env,
        PORT: String(port),
        ADMIN_EMAILS: adminEmail,
        DEMO_API_KEY: "nf_smoke_local",
        AUTH_URL: baseUrl,
      }),
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  let stderrBuf = "";
  let stdoutBuf = "";
  let exitCode: number | null = null;
  child.stdout.on("data", (d: Buffer) => {
    stdoutBuf += d.toString("utf8");
  });
  child.stderr.on("data", (d: Buffer) => {
    stderrBuf += d.toString("utf8");
  });
  child.on("exit", (code) => {
    exitCode = code ?? 1;
  });

  try {
    // 1. Health check
    const health = await waitForHealth(baseUrl, () => exitCode);
    if (health["ok"] !== true || health["sandbox"] !== true) {
      throw new Error(`Unexpected /v1/health payload: ${JSON.stringify(health)}`);
    }
    checks.push("GET /v1/health returned ok=true, sandbox=true");

    // 2. Bundled policies
    const polRes = await fetch(`${baseUrl}/v1/policies`);
    const polJson = (await polRes.json()) as { feeds?: Array<{ name: string }> };
    if (!polRes.ok || !polJson.feeds || polJson.feeds.length === 0) {
      throw new Error(`GET /v1/policies failed (${polRes.status})`);
    }
    checks.push(`GET /v1/policies listed ${polJson.feeds.length} feeds`);

    const issuedChallenge = "af".repeat(32);
    const observe = await fetch(baseUrl + "/v1/observe", {
      method: "POST",
      headers: {"content-type":"application/json", authorization:"Bearer nf_smoke_local"},
      body: JSON.stringify({ feed:"binance-spot-btcusdt-bid", challenge:issuedChallenge }),
    });
    const observation = await observe.json();
    if (!observe.ok || observation.evidenceKind!=="zk-nitro-v3" || observation.commitments?.challenge!==issuedChallenge
      || observation.receipt?.status!=="quota_used") throw new Error("Sandbox observation failed: " + JSON.stringify(observation));
    checks.push("POST /v1/observe consumed quota and returned the requested challenge");
    const archive = await fetch(baseUrl + "/v1/archive/" + observation.observationId);
    const saved = await archive.json();
    if (!archive.ok || saved.evidence?.proof !== observation.evidence.proof) throw new Error("Sandbox archive read failed.");
    checks.push("GET /v1/archive returned the recorded sandbox proof");

    // 4. Auth.js config + Email magic link sign-in
    const authCfgRes = await fetch(`${baseUrl}/api/auth/config`);
    const authCfg = (await authCfgRes.json()) as { enabled?: boolean; providers?: string[]; sandbox?: boolean };
    if (
      !authCfgRes.ok ||
      !authCfg.enabled ||
      !authCfg.sandbox ||
      !authCfg.providers?.includes("email") ||
      !authCfg.providers?.includes("passkey")
    ) {
      throw new Error(`Unexpected /api/auth/config: ${JSON.stringify(authCfg)}`);
    }
    checks.push("GET /api/auth/config verified Email + Passkey + sandbox");

    const unauthOverview = await fetch(`${baseUrl}/v1/admin/overview`);
    if (unauthOverview.status !== 401) {
      throw new Error(`Expected 401 for unauthenticated /v1/admin/overview, got ${unauthOverview.status}`);
    }
    checks.push("GET /v1/admin/overview rejected unauthenticated request with 401");

    const jar = new Map<string, string>();
    const csrfRes = await fetch(`${baseUrl}/api/auth/csrf`);
    mergeCookies(jar, csrfRes.headers);
    const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };

    const signInRes = await fetch(`${baseUrl}/api/auth/signin/email`, {
      method: "POST",
      redirect: "manual",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: cookieHeader(jar),
      },
      body: new URLSearchParams({ csrfToken, email: adminEmail, callbackUrl: `${baseUrl}/admin` }).toString(),
    });
    mergeCookies(jar, signInRes.headers);
    if (signInRes.status >= 400) {
      throw new Error(`Magic link sign-in initiation failed (${signInRes.status})`);
    }

    const linkRes = await fetch(`${baseUrl}/api/auth/sandbox-link?email=${encodeURIComponent(adminEmail)}`);
    const linkJson = (await linkRes.json()) as { url?: string };
    if (!linkRes.ok || !linkJson.url) {
      throw new Error(`Failed to fetch sandbox magic link (${linkRes.status})`);
    }

    const callbackRes = await fetch(linkJson.url, {
      redirect: "manual",
      headers: { Cookie: cookieHeader(jar) },
    });
    mergeCookies(jar, callbackRes.headers);
    if (callbackRes.status !== 302) {
      throw new Error(`Magic link callback expected 302, got ${callbackRes.status}`);
    }
    checks.push("Auth.js Email magic link flow established verified admin session cookie");

    // 5. Admin overview + CSRF check + settings update + custom policy CRUD + API key creation
    const overviewRes = await fetch(`${baseUrl}/v1/admin/overview`, {
      headers: { Cookie: cookieHeader(jar) },
    });
    if (!overviewRes.ok) {
      throw new Error(`Authenticated GET /v1/admin/overview failed (${overviewRes.status})`);
    }
    checks.push("Authenticated GET /v1/admin/overview succeeded");

    const csrfBlock = await fetch(`${baseUrl}/v1/admin/settings`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.example",
        Cookie: cookieHeader(jar),
      },
      body: JSON.stringify({ allowInlinePolicies: false }),
    });
    if (csrfBlock.status !== 403) {
      throw new Error(`Expected 403 for cross-origin admin mutation, got ${csrfBlock.status}`);
    }
    checks.push("Admin mutating route rejected cross-origin Origin header (403)");

    const updateRes = await fetch(`${baseUrl}/v1/admin/settings`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrl,
        Cookie: cookieHeader(jar),
      },
      body: JSON.stringify({
        auth: {
          apiKey: { enabled: true },
          x402: { enabled: true, priceUsd: "0.02" },
          mpp: { enabled: true, priceUsd: "0.03" },
        },
      }),
    });
    if (!updateRes.ok) {
      throw new Error(`PUT /v1/admin/settings failed (${updateRes.status}): ${await updateRes.text()}`);
    }
    checks.push("PUT /v1/admin/settings updated independent x402 ($0.02) and MPP ($0.03) pricing");

    const addPolicyRes = await fetch(`${baseUrl}/v1/admin/policies`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrl,
        Cookie: cookieHeader(jar),
      },
      body: JSON.stringify({
        policy: {
          version: 1,
          name: "smoke-custom-example",
          description: "Sandbox smoke test custom policy",
          request: { method: "GET", url: "https://api.example.com/v1/price" },
          output: [{ name: "price", type: "u128", scale: 8, expr: "dec($.price, 8)" }],
          time: { mode: "fetch", maxRequestDurationMs: 10000 },
        },
        enabled: true,
      }),
    });
    if (!addPolicyRes.ok) {
      const txt = await addPolicyRes.text();
      throw new Error(`POST /v1/admin/policies failed (${addPolicyRes.status}): ${txt}`);
    }
    const polAfter = (await (await fetch(`${baseUrl}/v1/policies`)).json()) as { feeds?: Array<{ name: string }> };
    if (!polAfter.feeds?.some((p) => p.name === "smoke-custom-example")) {
      throw new Error("Newly created custom policy did not appear in GET /v1/policies");
    }
    checks.push("POST /v1/admin/policies added a live custom feed visible in GET /v1/policies");

    const addKeyRes = await fetch(`${baseUrl}/v1/admin/api-keys`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrl,
        Cookie: cookieHeader(jar),
      },
      body: JSON.stringify({ label: "smoke-key", quotaLimit: 5 }),
    });
    const keyJson = (await addKeyRes.json()) as { apiKey?: string };
    if (!addKeyRes.ok || !keyJson.apiKey) {
      throw new Error(`POST /v1/admin/api-keys failed (${addKeyRes.status})`);
    }
    checks.push("POST /v1/admin/api-keys created a new API key");
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
    if (stdoutBuf.trim()) {
      errors.push(`Server stdout:\n${stdoutBuf.trim()}`);
    }
    if (stderrBuf.trim()) {
      errors.push(`Server stderr:\n${stderrBuf.trim()}`);
    }
  } finally {
    child.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 200));
    if (!child.killed) child.kill("SIGKILL");
  }

  return { ok: errors.length === 0, checks, errors };
}

export async function handleSandboxCommand(argv: readonly string[]): Promise<number> {
  const { flags } = parseArgs(argv);
  const asJson = flagBool(flags, "json");

  if (flagBool(flags, "help")) {
    console.log(`Usage: pnpm nf sandbox [options]

Starts the zero-cloud local NanoFetch sandbox (live HTTPS fetches, simulated proofs and the Admin Panel).

Options:
  --port <n>         API server port (default: 8787)
  --ui-port <n>      Vite dev UI port (default: 5173)
  --no-ui            Run only the gateway API server without Vite UI
  --admin-email <e>  Allowlisted admin email (default: admin@nanofetch.local)
  --smoke-test       Start sandbox on ephemeral port, run end-to-end API/Auth.js/Admin checks, then exit
  --json             Emit machine-readable JSON output (with --smoke-test)`);
    return 0;
  }

  if (flagBool(flags, "smoke-test")) {
    const res = await runSandboxSmokeTest();
    if (asJson) {
      printJson(res);
    } else if (res.ok) {
      console.log("Sandbox smoke test passed:");
      for (const c of res.checks) console.log(`  [PASS] ${c}`);
    } else {
      console.error("Sandbox smoke test failed:");
      for (const c of res.checks) console.error(`  [PASS] ${c}`);
      for (const e of res.errors) console.error(`  [FAIL] ${e}`);
    }
    return res.ok ? 0 : 1;
  }

  const root = findRepoRoot();
  const apiPort = flagString(flags, "port") ?? "8787";
  const uiPort = flagString(flags, "ui-port") ?? "5173";
  const noUi = flagBool(flags, "no-ui");
  const adminEmail = flagString(flags, "admin-email") ?? process.env["ADMIN_EMAILS"] ?? "admin@nanofetch.local";
  const env = withLocalBinPath({
    ...process.env,
    PORT: apiPort,
    ADMIN_EMAILS: adminEmail,
    AUTH_URL: noUi ? `http://localhost:${apiPort}` : `http://localhost:${uiPort}`,
    VITE_GATEWAY_TARGET: `http://127.0.0.1:${apiPort}`,
  });

  const apiProc = spawn(process.execPath, [resolve(root, "packages/service/src/dev.ts"), "--sandbox"], {
    cwd: resolve(root, "packages/service"),
    env,
    stdio: "inherit",
  });

  let uiProc: ReturnType<typeof spawn> | undefined;
  if (!noUi) {
    uiProc = spawn(
      "pnpm",
      ["--dir", resolve(root, "packages/service"), "exec", "vite", "--config", "web/vite.config.ts", "--port", uiPort, "--host", "localhost"],
      { cwd: root, env, stdio: "inherit" },
    );
  }

  console.log(`\nNanoFetch Local Sandbox starting...`);
  console.log(`  API:         http://127.0.0.1:${apiPort}/v1/health`);
  if (!noUi) {
    console.log(`  Console UI:  http://localhost:${uiPort}/`);
    console.log(`  Admin Panel: http://localhost:${uiPort}/admin`);
  }
  console.log(`  Admin Email: ${adminEmail} (magic links appear in Admin UI & terminal; Passkeys work on localhost)\n`);

  const shutdown = () => {
    apiProc.kill("SIGTERM");
    uiProc?.kill("SIGTERM");
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  return await new Promise<number>((resolveCode) => {
    apiProc.on("exit", (code) => {
      uiProc?.kill("SIGTERM");
      resolveCode(code ?? 0);
    });
  });
}
