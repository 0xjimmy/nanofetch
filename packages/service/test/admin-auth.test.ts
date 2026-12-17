import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import type { D1Database, R2Bucket } from "@cloudflare/workers-types";
import { Header } from "mppx/x402";
import { describe, expect, it, vi } from "vitest";

import { createD1AuthAdapter, createMemoryAuthAdapter } from "../src/auth/adapter.ts";
import { createApp } from "../src/gateway/index.ts";
import { registerAdminAndAuthRoutes } from "../src/gateway/routes/admin.ts";
import { D1R2Store, MemoryStore } from "../src/store/index.ts";
import { testProofs, zkFixture as fixture } from "./proof-fixture.ts";

const migration0001 = readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf8");
const migration0002 = readFileSync(new URL("../migrations/0002_admin_and_auth.sql", import.meta.url), "utf8");

function makeSqliteD1(applyMigrations: string[]) {
  const sqlite = new DatabaseSync(":memory:");
  for (const sql of applyMigrations) sqlite.exec(sql);
  const db = {
    prepare(query: string) {
      const indexes: number[] = [];
      const stmt = sqlite.prepare(query.replace(/\?(\d+)/g, (_, idx: string) => {
        indexes.push(Number(idx) - 1);
        return "?";
      }));
      let values: SQLInputValue[] = [];
      const getArgs = () => indexes.length ? indexes.map((i) => values[i] ?? null) : values;
      return {
        bind(...args: SQLInputValue[]) {
          values = args;
          return this;
        },
        async first(col?: string) {
          const row = stmt.get(...getArgs());
          return (col === undefined ? row : row?.[col]) ?? null;
        },
        async all() { return { success: true, results: stmt.all(...getArgs()) }; },
        async run() {
          const res = stmt.run(...getArgs());
          return { success: true, meta: { changes: Number(res.changes) } };
        },
      };
    },
    async batch(stmts: { all(): Promise<{ results: unknown[]; success: boolean }> }[]) {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const out = [];
        for (const s of stmts) out.push(await s.all());
        sqlite.exec("COMMIT");
        return out;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    },
  } as unknown as D1Database;
  return { db, sqlite };
}

function makeMockR2(): R2Bucket {
  const map = new Map<string, Uint8Array>();
  return {
    async put(key: string, body: string | Uint8Array) {
      map.set(key, typeof body === "string" ? new TextEncoder().encode(body) : new Uint8Array(body));
      return null;
    },
    async get(key: string) {
      const b = map.get(key);
      return b ? { async text() { return new TextDecoder().decode(b); }, async arrayBuffer() { return b.slice().buffer; } } : null;
    },
    async delete(key: string) { map.delete(key); },
    async list() { return { objects: [], truncated: false }; },
  } as unknown as R2Bucket;
}

function extractCookies(res: Response): string {
  const raw = res.headers.getSetCookie?.() ?? [];
  return raw.map((c) => c.split(";")[0]).filter(Boolean).join("; ");
}

function mergeCookies(prev: string, next: string): string {
  const jar = new Map<string, string>();
  for (const part of [prev, next]) {
    for (const pair of part.split(";")) {
      const trimmed = pair.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf("=");
      if (eq > 0) jar.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
    }
  }
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

describe("Auth.js (Email + Passkey) and Admin Panel", () => {
  it("reports d1Ready=false on an unmigrated D1 database and d1Ready=true after migrations", async () => {
    const empty = makeSqliteD1([]);
    const emptyStore = new D1R2Store(empty.db, makeMockR2());
    expect((await emptyStore.healthCheck()).d1Ready).toBe(false);

    const migrated = makeSqliteD1([migration0001, migration0002]);
    const okStore = new D1R2Store(migrated.db, makeMockR2());
    expect((await okStore.healthCheck()).d1Ready).toBe(true);
  });

  it("round-trips Auth.js user, session, token, and Passkey authenticator records in D1", async () => {
    const { db } = makeSqliteD1([migration0001, migration0002]);
    const adapter = createD1AuthAdapter(db);

    const user = await adapter.createUser!({
      id: "u_1",
      email: "Admin@Example.com",
      name: "Admin",
      emailVerified: new Date(1700000000000),
      image: null,
    });
    expect(user.email).toBe("admin@example.com");
    expect((await adapter.getUserByEmail!("ADMIN@example.com"))?.id).toBe("u_1");

    await adapter.createVerificationToken!({
      identifier: "admin@example.com",
      token: "tok_123",
      expires: new Date(Date.now() + 60_000),
    });
    const uses = await Promise.all([0, 1].map(() =>
      adapter.useVerificationToken!({ identifier: "admin@example.com", token: "tok_123" })));
    expect(uses.filter(token => token?.token === "tok_123")).toHaveLength(1);
    expect(await adapter.useVerificationToken!({ identifier: "admin@example.com", token: "tok_123" })).toBeNull();

    await adapter.createAuthenticator!({
      credentialID: "cred_abc",
      userId: "u_1",
      providerAccountId: "cred_abc",
      credentialPublicKey: "pk_base64",
      counter: 1,
      credentialDeviceType: "multiDevice",
      credentialBackedUp: true,
      transports: "internal,hybrid",
    });
    const list = await adapter.listAuthenticatorsByUserId!("u_1");
    expect(list).toHaveLength(1);
    const updated = await adapter.updateAuthenticatorCounter!("cred_abc", 2);
    expect(updated.counter).toBe(2);
  });

  const origins = ["http://localhost:8787", "https://nanofetch.dev", "https://nanofetch.0xjimmy.xyz"];
  it.each(origins)("keeps magic links, cookies and CSRF checks on %s", async (origin) => {
    const store = new MemoryStore();
    const adapter = createMemoryAuthAdapter();
    const sendEmail = vi.fn(async (_message: { from: string; to: string; subject: string; text: string }) => {});

    const app = createApp({
      store,
      runtime: "node-dev",
      sandbox: true,
      adminAuthEnabled: true,
      mppSecretKey: "test-mpp-secret-key-0123456789abcdef",
      proofs: testProofs(),
      prover: {
        configured: true,
        async health() { return { ok: true, supportedEvidenceKinds: ["zk-nitro-v3"] }; },
        observe: vi.fn(async () => ({ ok: true as const, envelope: fixture, durationMs: 5 })),
      },
      registerExtraRoutes(honoApp, deps) {
        registerAdminAndAuthRoutes(honoApp, deps, {
          adapter,
          secret: "authjs-test-secret-0123456789abcdef",
          adminEmails: ["jimmy@example.com"],
          emailFrom: "login@oracle.example",
          sendEmail,
        });
      },
    });

    const providers = await app.request(`${origin}/api/auth/providers`);
    expect(await providers.json()).toMatchObject({
      email: { callbackUrl: `${origin}/api/auth/callback/email` },
      passkey: { callbackUrl: `${origin}/api/auth/callback/passkey` },
    });

    // Unauthenticated admin overview is 401
    expect((await app.request(`${origin}/v1/admin/overview`)).status).toBe(401);

    // Fetch Auth.js CSRF token
    const csrfRes = await app.request(`${origin}/api/auth/csrf`);
    expect(csrfRes.status).toBe(200);
    let cookieJar = extractCookies(csrfRes);
    const { csrfToken } = await csrfRes.json() as { csrfToken: string };

    // Non-allowlisted email must NOT receive a magic link
    const badRes = await app.request(`${origin}/api/auth/signin/email`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookieJar },
      body: new URLSearchParams({ csrfToken, email: "intruder@evil.com", callbackUrl: `${origin}/admin` }),
    });
    expect(sendEmail).not.toHaveBeenCalled();
    void badRes;

    // Allowlisted email receives magic link
    const okSignIn = await app.request(`${origin}/api/auth/signin/email`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookieJar },
      body: new URLSearchParams({ csrfToken, email: "jimmy@example.com", callbackUrl: `${origin}/admin` }),
    });
    expect(okSignIn.status).toBeLessThan(400);
    expect(sendEmail).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      from: "login@oracle.example", to: "jimmy@example.com",
    }));
    const capturedLink = sendEmail.mock.calls[0]![0].text.split("\n").find(line => line.startsWith("http"))!;
    expect(capturedLink.startsWith(`${origin}/api/auth/callback/email?`)).toBe(true);
    expect(new URL(capturedLink).searchParams.get("callbackUrl")).toBe(`${origin}/admin`);

    // Follow magic link to establish session cookie
    const callbackRes = await app.request(capturedLink, { headers: { Cookie: cookieJar } });
    expect(callbackRes.headers.get("location")).toBe(`${origin}/admin`);
    const cookies = callbackRes.headers.getSetCookie().join(";");
    expect(cookies).not.toMatch(/domain=/i);
    if (origin.startsWith("https:")) expect(cookies).toMatch(/__Secure-authjs.session-token=.*; Secure/i);
    cookieJar = mergeCookies(cookieJar, extractCookies(callbackRes));

    // Authenticated overview succeeds
    const overviewRes = await app.request(`${origin}/v1/admin/overview`, {
      headers: { Cookie: cookieJar },
    });
    expect(overviewRes.status).toBe(200);
    const overview = await overviewRes.json() as { session: { email: string } };
    expect(overview.session.email).toBe("jimmy@example.com");

    // Cross-origin cookie mutation is blocked with 403
    const csrfBlocked = await app.request(`${origin}/v1/admin/settings`, {
      method: "PUT",
      headers: {
        Cookie: cookieJar,
        Origin: origin === "https://nanofetch.dev" ? "https://nanofetch.0xjimmy.xyz" : "https://nanofetch.dev",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ allowInlinePolicies: false }),
    });
    expect(csrfBlocked.status).toBe(403);
  });

  it("manages dynamic policies, API keys, and independent x402/MPP toggles and prices live", async () => {
    const store = new MemoryStore();
    const adapter = createMemoryAuthAdapter();
    const adminHeaders = { Authorization: "Bearer test-admin-token", "Content-Type": "application/json" };

    const app = createApp({
      store,
      runtime: "node-dev",
      adminAuthEnabled: true,
      mppSecretKey: "test-mpp-secret-key-0123456789abcdef",
      proofs: testProofs(),
      prover: {
        configured: true,
        async health() { return { ok: true, supportedEvidenceKinds: ["zk-nitro-v3"] }; },
        observe: vi.fn(async () => ({ ok: true as const, envelope: fixture, durationMs: 5 })),
      },
      registerExtraRoutes(honoApp, deps) {
        registerAdminAndAuthRoutes(honoApp, deps, {
          adapter,
          secret: "authjs-test-secret-0123456789abcdef",
          adminEmails: ["jimmy@example.com"],
          emailFrom: "NanoFetch <no-reply@example.com>",
          adminApiToken: "test-admin-token",
        });
      },
    });

    // 1. Add a custom policy without feedId (auto-computed)
    const addPolicyRes = await app.request("https://nanofetch.dev/v1/admin/policies", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        policy: {
          version: 1,
          name: "custom-eth-spot",
          description: "Custom ETH spot price",
          request: { method: "GET", url: "https://api.binance.com/api/v3/ticker/price?symbol=ETHUSDT" },
          output: [{ name: "price", type: "u128", scale: 8, expr: "dec($.price, 8)" }],
          time: { mode: "fetch", maxRequestDurationMs: 10000 },
        },
      }),
    });
    expect(addPolicyRes.status).toBe(201);
    const publicPolicies = await (await app.request("https://nanofetch.dev/v1/policies")).json() as {
      feeds: Array<{ name: string }>;
    };
    expect(publicPolicies.feeds.some((f) => f.name === "custom-eth-spot")).toBe(true);

    // 2. Disable the policy -> disappears from public catalog
    const disablePolicyRes = await app.request("https://nanofetch.dev/v1/admin/policies/custom-eth-spot", {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({ enabled: false }),
    });
    expect(disablePolicyRes.status).toBe(200);
    const afterDisable = await (await app.request("https://nanofetch.dev/v1/policies")).json() as {
      feeds: Array<{ name: string }>;
    };
    expect(afterDisable.feeds.some((f) => f.name === "custom-eth-spot")).toBe(false);

    // 3. Configure independent x402 ($0.02) and MPP ($0.05) on Base Mainnet + disable API keys
    const saveSettingsRes = await app.request("https://nanofetch.dev/v1/admin/settings", {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({
        allowInlinePolicies: false,
        auth: {
          apiKey: { enabled: false },
          x402: { enabled: true, priceUsd: "0.02" },
          mpp: { enabled: true, priceUsd: "0.05" },
        },
        payments: {
          network: { preset: "base-mainnet-usdc" },
          recipient: "0x0000000000000000000000000000000000000002",
        },
      }),
    });
    expect(saveSettingsRes.status).toBe(200);

    // 4. Create an API key -> rejected while API keys are disabled
    const createKeyRes = await app.request("https://nanofetch.dev/v1/admin/api-keys", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ label: "Test Bot", quotaLimit: 5 }),
    });
    expect(createKeyRes.status).toBe(201);
    const { apiKey } = await createKeyRes.json() as { apiKey: string };

    const blockedKey = await app.request("https://nanofetch.dev/v1/observe", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": apiKey },
      body: JSON.stringify({ feed: "hyperliquid-perp-btc-mark" }),
    });
    expect(blockedKey.status).toBe(401);
    expect(await blockedKey.json()).toMatchObject({ code: "api_key_disabled" });

    // 5. Unauthenticated observe returns 402 with Base Mainnet eip155:8453 and x402=$0.02 (20000 atomic) + MPP WWW-Authenticate
    const challengeRes = await app.request("https://nanofetch.dev/v1/observe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ feed: "hyperliquid-perp-btc-mark" }),
    });
    expect(challengeRes.status).toBe(402);
    expect(challengeRes.headers.get("WWW-Authenticate")).toBeTruthy();
    const x402Terms = Header.decodePaymentRequired(challengeRes.headers.get("PAYMENT-REQUIRED") ?? "");
    expect(x402Terms.accepts[0]).toMatchObject({
      network: "eip155:8453",
      amount: "20000",
      payTo: "0x0000000000000000000000000000000000000002",
    });

    // 6. Disable MPP -> WWW-Authenticate is stripped on 402
    await app.request("https://nanofetch.dev/v1/admin/settings", {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ auth: { mpp: { enabled: false } } }),
    });
    const x402Only = await app.request("https://nanofetch.dev/v1/observe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ feed: "hyperliquid-perp-btc-mark" }),
    });
    expect(x402Only.status).toBe(402);
    expect(x402Only.headers.get("PAYMENT-REQUIRED")).toBeTruthy();
    expect(x402Only.headers.get("WWW-Authenticate")).toBeNull();
  });
});
