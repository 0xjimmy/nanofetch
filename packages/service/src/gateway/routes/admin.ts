import type { Hono } from "hono";

import { handleAuthRequest, normalizeAdminEmails, resolveAdminSession } from "../../auth/config.ts";
import type { AdminAuthOptions, AdminSession } from "../../auth/config.ts";
import {
  computeFeedId,
  getEffectivePolicyCatalog,
  resolveRequestAndHash,
  sha256Hex,
  toPolicyCatalogEntry,
  validateAndHashPolicy,
} from "../../protocol/index.ts";
import type { FeedPolicy } from "../../types.ts";
import { getDepsRuntime, isObject, readJsonBody } from "../app.ts";
import type { GatewayDependencies } from "../app.ts";
import { validateRuntimeSettingsPatch } from "../runtime-config.ts";

function isSameOriginMutation(request: Request): boolean {
  const url = new URL(request.url);
  const origin = request.headers.get("Origin");
  if (origin && origin !== url.origin) return false;
  const secFetchSite = request.headers.get("Sec-Fetch-Site");
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") return false;
  return true;
}

function generateApiKey(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return "nf_" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function registerAdminAndAuthRoutes(
  app: Hono,
  deps: GatewayDependencies,
  authOptions: AdminAuthOptions,
): void {
  const sandboxLinks = new Map<string, { email: string; url: string; createdAtMs: number }>();
  const effectiveAuth: AdminAuthOptions = {
    ...authOptions,
    onSandboxMagicLink: (entry) => {
      sandboxLinks.set(entry.email, entry);
      authOptions.onSandboxMagicLink?.(entry);
    },
  };

  app.get("/api/auth/config", (c) => {
    const allowed = normalizeAdminEmails(effectiveAuth.adminEmails);
    return c.json({
      enabled: Boolean(effectiveAuth.secret && allowed.size > 0),
      providers: ["email", "passkey"],
      emailDelivery: effectiveAuth.sendEmail ? "cloudflare" : effectiveAuth.resendApiKey?.trim()
        ? "resend"
        : effectiveAuth.sandbox
          ? "sandbox-console"
          : "unconfigured",
      sandbox: Boolean(effectiveAuth.sandbox),
      ...(effectiveAuth.sandbox ? { sandboxAdminEmails: [...allowed] } : {}),
    });
  });

  if (effectiveAuth.sandbox) {
    app.get("/api/auth/sandbox-link", (c) => {
      const email = c.req.query("email")?.trim().toLowerCase();
      const entry = email ? sandboxLinks.get(email) : [...sandboxLinks.values()].at(-1);
      if (!entry) return c.json({ ok: false, message: "No sandbox magic link requested yet." }, 404);
      return c.json({ ok: true, ...entry });
    });
  }

  app.all("/api/auth/*", async (c) => {
    return handleAuthRequest(c.req.raw, effectiveAuth);
  });

  async function requireAdmin(request: Request): Promise<{ ok: true; session: AdminSession } | { ok: false; response: Response }> {
    const allowed = normalizeAdminEmails(effectiveAuth.adminEmails);
    if (!effectiveAuth.secret || allowed.size === 0) {
      return {
        ok: false,
        response: Response.json({
          code: "admin_not_configured",
          message: "Configure AuthSecret and ADMIN_EMAILS to enable the Admin Panel.",
        }, { status: 503 }),
      };
    }
    const session = await resolveAdminSession(request, effectiveAuth);
    if (!session) {
      return {
        ok: false,
        response: Response.json({ code: "unauthorized", message: "Admin sign-in required." }, { status: 401 }),
      };
    }
    if (session.via === "authjs" && !["GET", "HEAD", "OPTIONS"].includes(request.method.toUpperCase())) {
      if (!isSameOriginMutation(request)) {
        return {
          ok: false,
          response: Response.json({ code: "csrf_rejected", message: "Cross-origin admin mutation rejected." }, { status: 403 }),
        };
      }
    }
    return { ok: true, session };
  }

  app.get("/v1/admin/overview", async (c) => {
    const auth = await requireAdmin(c.req.raw);
    if (!auth.ok) return auth.response;
    const [{ settings, paymentGate }, policies, apiKeys] = await Promise.all([
      getDepsRuntime(deps),
      getEffectivePolicyCatalog(deps.store, { includeDisabled: true }),
      deps.store.listApiKeys(),
    ]);
    const authenticators = auth.session.userId && effectiveAuth.adapter.listAuthenticatorsByUserId
      ? await effectiveAuth.adapter.listAuthenticatorsByUserId(auth.session.userId)
      : [];
    return c.json({
      session: {
        email: auth.session.email,
        via: auth.session.via,
        passkeyCount: authenticators.length,
        authenticators: authenticators.map((a) => ({
          credentialID: a.credentialID,
          deviceType: a.credentialDeviceType,
          backedUp: a.credentialBackedUp,
          transports: a.transports ?? "",
        })),
      },
      settings,
      paymentsConfigured: Boolean(paymentGate),
      policies,
      apiKeys,
    });
  });

  app.put("/v1/admin/settings", async (c) => {
    const auth = await requireAdmin(c.req.raw);
    if (!auth.ok) return auth.response;
    try {
      const { value } = await readJsonBody(c.req.raw);
      const { settings: current } = await getDepsRuntime(deps);
      const next = validateRuntimeSettingsPatch(current, value);
      await deps.store.saveGatewaySettings(next);
      const refreshed = await getDepsRuntime(deps);
      return c.json({ ok: true, settings: refreshed.settings, paymentsConfigured: Boolean(refreshed.paymentGate) });
    } catch (error) {
      return c.json({ code: "invalid_settings", message: error instanceof Error ? error.message : "Invalid settings." }, 400);
    }
  });

  app.get("/v1/admin/policies", async (c) => {
    const auth = await requireAdmin(c.req.raw);
    if (!auth.ok) return auth.response;
    const policies = await getEffectivePolicyCatalog(deps.store, { includeDisabled: true });
    return c.json({ policies, count: policies.length });
  });

  async function upsertPolicyHandler(rawInput: unknown, expectedName?: string) {
    if (!isObject(rawInput)) throw new Error("Provide a policy object or { policy, enabled }.");
    const wrapperPolicy = isObject(rawInput["policy"]) ? rawInput["policy"] : rawInput;
    const enabled = typeof rawInput["enabled"] === "boolean" ? rawInput["enabled"] : true;
    const draft: Record<string, unknown> = { ...wrapperPolicy };
    if (typeof draft["name"] === "string" && (!draft["feedId"] || typeof draft["feedId"] !== "string")) {
      draft["feedId"] = await computeFeedId(draft["name"]);
    }
    const { policy, policyHash } = await validateAndHashPolicy(draft);
    if (expectedName && policy.name !== expectedName) {
      throw new Error(`Policy name '${policy.name}' must match path '${expectedName}'.`);
    }
    const { requestHash } = await resolveRequestAndHash(policy);
    await deps.store.upsertManagedPolicy({
      name: policy.name,
      policy,
      policyHash,
      requestHash,
      feedId: policy.feedId,
      enabled,
      source: "custom",
      updatedAtMs: Date.now(),
    });
    return toPolicyCatalogEntry(policy, { enabled, source: "custom" });
  }

  app.post("/v1/admin/policies", async (c) => {
    const auth = await requireAdmin(c.req.raw);
    if (!auth.ok) return auth.response;
    try {
      const { value } = await readJsonBody(c.req.raw, { integerTokensOnly: true });
      const entry = await upsertPolicyHandler(value);
      return c.json({ ok: true, policy: entry }, 201);
    } catch (error) {
      return c.json({ code: "invalid_policy", message: error instanceof Error ? error.message : "Invalid policy." }, 400);
    }
  });

  app.put("/v1/admin/policies/:name", async (c) => {
    const auth = await requireAdmin(c.req.raw);
    if (!auth.ok) return auth.response;
    try {
      const { value } = await readJsonBody(c.req.raw, { integerTokensOnly: true });
      const entry = await upsertPolicyHandler(value, c.req.param("name"));
      return c.json({ ok: true, policy: entry });
    } catch (error) {
      return c.json({ code: "invalid_policy", message: error instanceof Error ? error.message : "Invalid policy." }, 400);
    }
  });

  app.patch("/v1/admin/policies/:name", async (c) => {
    const auth = await requireAdmin(c.req.raw);
    if (!auth.ok) return auth.response;
    try {
      const name = c.req.param("name");
      const { value } = await readJsonBody(c.req.raw);
      if (!isObject(value) || typeof value["enabled"] !== "boolean") {
        throw new Error("Provide { enabled: boolean }.");
      }
      const all = await getEffectivePolicyCatalog(deps.store, { includeDisabled: true });
      const existing = all.find((p) => p.name === name);
      if (!existing) return c.json({ code: "policy_not_found", message: `Policy '${name}' not found.` }, 404);
      const source: "bundled" | "custom" = existing.source === "custom" ? "custom" : "bundled";
      await deps.store.upsertManagedPolicy({
        name: existing.name,
        policy: existing.policy as FeedPolicy,
        policyHash: existing.policyHash,
        requestHash: existing.requestHash,
        feedId: existing.feedId,
        enabled: value["enabled"],
        source,
        updatedAtMs: Date.now(),
      });
      return c.json({
        ok: true,
        policy: await toPolicyCatalogEntry(existing.policy, { enabled: value["enabled"], source }),
      });
    } catch (error) {
      return c.json({ code: "invalid_request", message: error instanceof Error ? error.message : "Invalid request." }, 400);
    }
  });

  app.delete("/v1/admin/policies/:name", async (c) => {
    const auth = await requireAdmin(c.req.raw);
    if (!auth.ok) return auth.response;
    const deleted = await deps.store.deleteManagedPolicy(c.req.param("name"));
    return c.json({ ok: true, deleted });
  });

  app.get("/v1/admin/api-keys", async (c) => {
    const auth = await requireAdmin(c.req.raw);
    if (!auth.ok) return auth.response;
    const apiKeys = await deps.store.listApiKeys();
    return c.json({ apiKeys, count: apiKeys.length });
  });

  app.post("/v1/admin/api-keys", async (c) => {
    const auth = await requireAdmin(c.req.raw);
    if (!auth.ok) return auth.response;
    try {
      const { value } = await readJsonBody(c.req.raw);
      if (!isObject(value)) throw new Error("Provide { label, quotaLimit }.");
      const label = typeof value["label"] === "string" ? value["label"].trim() : "";
      const quotaLimit = Number(value["quotaLimit"] ?? 100);
      if (!label || label.length > 80) throw new Error("label must be 1 to 80 characters.");
      if (!Number.isSafeInteger(quotaLimit) || quotaLimit < 1 || quotaLimit > 1_000_000_000) {
        throw new Error("quotaLimit must be a positive integer.");
      }
      const plaintext = typeof value["key"] === "string" && value["key"].trim().length >= 16
        ? value["key"].trim()
        : generateApiKey();
      const keyHash = await sha256Hex(plaintext);
      const record = {
        keyHash,
        label,
        quotaLimit,
        quotaUsed: 0,
        disabled: false,
        createdAtMs: Date.now(),
      };
      await deps.store.seedApiKey(record);
      return c.json({ ok: true, apiKey: plaintext, record }, 201);
    } catch (error) {
      return c.json({ code: "invalid_api_key_request", message: error instanceof Error ? error.message : "Invalid API key request." }, 400);
    }
  });

  app.patch("/v1/admin/api-keys/:keyHash", async (c) => {
    const auth = await requireAdmin(c.req.raw);
    if (!auth.ok) return auth.response;
    try {
      const { value } = await readJsonBody(c.req.raw);
      if (!isObject(value)) throw new Error("Provide { label?, quotaLimit?, disabled? }.");
      const patch: { label?: string; quotaLimit?: number; disabled?: boolean } = {};
      if (value["label"] !== undefined) {
        if (typeof value["label"] !== "string" || !value["label"].trim()) throw new Error("Invalid label.");
        patch.label = value["label"].trim();
      }
      if (value["quotaLimit"] !== undefined) {
        const q = Number(value["quotaLimit"]);
        if (!Number.isSafeInteger(q) || q < 0) throw new Error("Invalid quotaLimit.");
        patch.quotaLimit = q;
      }
      if (value["disabled"] !== undefined) {
        if (typeof value["disabled"] !== "boolean") throw new Error("disabled must be boolean.");
        patch.disabled = value["disabled"];
      }
      const updated = await deps.store.updateApiKey(c.req.param("keyHash"), patch);
      if (!updated) return c.json({ code: "api_key_not_found", message: "API key not found." }, 404);
      return c.json({ ok: true, record: updated });
    } catch (error) {
      return c.json({ code: "invalid_request", message: error instanceof Error ? error.message : "Invalid request." }, 400);
    }
  });

  app.delete("/v1/admin/api-keys/:keyHash", async (c) => {
    const auth = await requireAdmin(c.req.raw);
    if (!auth.ok) return auth.response;
    const deleted = await deps.store.deleteApiKey(c.req.param("keyHash"));
    return c.json({ ok: true, deleted });
  });
}
