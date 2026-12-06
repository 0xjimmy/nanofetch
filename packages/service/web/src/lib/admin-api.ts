import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import type { ApiKeyRecord, GatewayRuntimeSettings, PolicyCatalogEntry } from "../../../src/types.ts";
import { gatewayUrl } from "./api.ts";

export interface AuthPublicConfig {
  enabled: boolean;
  providers: string[];
  emailDelivery: "cloudflare" | "resend" | "sandbox-console" | "unconfigured";
  sandbox: boolean;
  sandboxAdminEmails?: string[];
}

export interface AdminOverview {
  session: {
    email: string;
    via: "authjs" | "api-token";
    passkeyCount: number;
    authenticators: Array<{
      credentialID: string;
      deviceType: string;
      backedUp: boolean;
      transports: string;
    }>;
  };
  settings: GatewayRuntimeSettings;
  paymentsConfigured: boolean;
  policies: PolicyCatalogEntry[];
  apiKeys: ApiKeyRecord[];
}

async function fetchJson<T>(baseUrl: string, path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(gatewayUrl(baseUrl, path), {
    credentials: "include",
    cache: "no-store",
    ...init,
  });
  const text = await response.text();
  let parsed: unknown = null;
  if (text) {
    try { parsed = JSON.parse(text); } catch { parsed = text; }
  }
  if (!response.ok) {
    const msg = parsed && typeof parsed === "object" && "message" in parsed && typeof (parsed as { message: unknown }).message === "string"
      ? (parsed as { message: string }).message
      : `HTTP ${response.status}`;
    const err = new Error(msg) as Error & { status?: number };
    err.status = response.status;
    throw err;
  }
  return parsed as T;
}

export async function getAuthConfig(baseUrl: string): Promise<AuthPublicConfig> {
  return fetchJson<AuthPublicConfig>(baseUrl, "/api/auth/config");
}

async function getCsrfToken(baseUrl: string): Promise<string> {
  const data = await fetchJson<{ csrfToken: string }>(baseUrl, "/api/auth/csrf");
  if (!data?.csrfToken) throw new Error("Failed to fetch Auth.js CSRF token.");
  return data.csrfToken;
}

function extractAuthRedirectError(rawText: string): string | null {
  if (!rawText) return null;
  try {
    const parsed = JSON.parse(rawText) as { url?: string };
    if (typeof parsed.url === "string") {
      const target = new URL(parsed.url, window.location.origin);
      const errCode = target.searchParams.get("error");
      if (errCode) {
        if (errCode === "AccessDenied" || errCode === "EmailSignin" || errCode === "Configuration") {
          return "Sign-in rejected. Check that this email address is listed in ADMIN_EMAILS.";
        }
        return `Authentication error: ${errCode}`;
      }
    }
  } catch {
    // non-JSON response
  }
  return null;
}

export async function requestEmailSignIn(baseUrl: string, email: string): Promise<{ ok: boolean; sandboxUrl?: string }> {
  const csrfToken = await getCsrfToken(baseUrl);
  const body = new URLSearchParams({
    csrfToken,
    email: email.trim().toLowerCase(),
    callbackUrl: `${window.location.origin}/admin`,
    json: "true",
  });
  const response = await fetch(gatewayUrl(baseUrl, "/api/auth/signin/email"), {
    method: "POST",
    credentials: "include",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
      "X-Auth-Return-Redirect": "1",
    },
    body,
    redirect: "manual",
  });
  const text = await response.text().catch(() => "");
  if (response.status >= 400) {
    throw new Error(text || `Email sign-in failed (HTTP ${response.status}). Check that this email is in ADMIN_EMAILS.`);
  }
  const redirectError = extractAuthRedirectError(text);
  if (redirectError) throw new Error(redirectError);

  let sandboxUrl: string | undefined;
  try {
    const sb = await fetchJson<{ ok: boolean; url?: string }>(
      baseUrl,
      `/api/auth/sandbox-link?email=${encodeURIComponent(email.trim().toLowerCase())}`,
    );
    if (sb.ok && sb.url) sandboxUrl = sb.url;
  } catch {
    // Non-sandbox deployments return 404 here.
  }
  return { ok: true, ...(sandboxUrl ? { sandboxUrl } : {}) };
}

export async function runPasskeyFlow(baseUrl: string, action: "authenticate" | "register"): Promise<void> {
  const csrfToken = await getCsrfToken(baseUrl);
  const options = await fetchJson<{
    action: "authenticate" | "register";
    options: Parameters<typeof startAuthentication>[0] & Parameters<typeof startRegistration>[0];
  }>(baseUrl, `/api/auth/webauthn-options/passkey?action=${action}`);

  const credential = action === "register"
    ? await startRegistration(options.options)
    : await startAuthentication(options.options);

  const form = new URLSearchParams({
    csrfToken,
    action,
    data: JSON.stringify(credential),
    callbackUrl: `${window.location.origin}/admin`,
    json: "true",
  });
  const res = await fetch(gatewayUrl(baseUrl, "/api/auth/callback/passkey"), {
    method: "POST",
    credentials: "include",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
      "X-Auth-Return-Redirect": "1",
    },
    body: form,
    redirect: "manual",
  });
  const text = await res.text().catch(() => "");
  if (res.status >= 400) {
    throw new Error(`Passkey ${action} failed (HTTP ${res.status}).`);
  }
  const redirectError = extractAuthRedirectError(text);
  if (redirectError) throw new Error(redirectError);
}

export async function signOutAdmin(baseUrl: string): Promise<void> {
  const csrfToken = await getCsrfToken(baseUrl);
  const body = new URLSearchParams({
    csrfToken,
    callbackUrl: `${window.location.origin}/admin`,
    json: "true",
  });
  await fetch(gatewayUrl(baseUrl, "/api/auth/signout"), {
    method: "POST",
    credentials: "include",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "X-Auth-Return-Redirect": "1",
    },
    body,
    redirect: "manual",
  });
}

export async function getAdminOverview(baseUrl: string): Promise<AdminOverview> {
  return fetchJson<AdminOverview>(baseUrl, "/v1/admin/overview");
}

export async function saveAdminSettings(baseUrl: string, patch: unknown) {
  return fetchJson<{ ok: boolean; settings: GatewayRuntimeSettings; paymentsConfigured: boolean }>(
    baseUrl,
    "/v1/admin/settings",
    { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch) },
  );
}

export async function upsertAdminPolicy(baseUrl: string, policy: unknown, enabled = true) {
  return fetchJson<{ ok: boolean; policy: PolicyCatalogEntry }>(
    baseUrl,
    "/v1/admin/policies",
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ policy, enabled }) },
  );
}

export async function toggleAdminPolicy(baseUrl: string, name: string, enabled: boolean) {
  return fetchJson<{ ok: boolean; policy: PolicyCatalogEntry }>(
    baseUrl,
    `/v1/admin/policies/${encodeURIComponent(name)}`,
    { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled }) },
  );
}

export async function deleteAdminPolicy(baseUrl: string, name: string) {
  return fetchJson<{ ok: boolean; deleted: boolean }>(
    baseUrl,
    `/v1/admin/policies/${encodeURIComponent(name)}`,
    { method: "DELETE" },
  );
}

export async function createAdminApiKey(baseUrl: string, label: string, quotaLimit: number) {
  return fetchJson<{ ok: boolean; apiKey: string; record: ApiKeyRecord }>(
    baseUrl,
    "/v1/admin/api-keys",
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ label, quotaLimit }) },
  );
}

export async function patchAdminApiKey(
  baseUrl: string,
  keyHash: string,
  patch: { label?: string; quotaLimit?: number; disabled?: boolean },
) {
  return fetchJson<{ ok: boolean; record: ApiKeyRecord }>(
    baseUrl,
    `/v1/admin/api-keys/${encodeURIComponent(keyHash)}`,
    { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch) },
  );
}

export async function deleteAdminApiKey(baseUrl: string, keyHash: string) {
  return fetchJson<{ ok: boolean; deleted: boolean }>(
    baseUrl,
    `/v1/admin/api-keys/${encodeURIComponent(keyHash)}`,
    { method: "DELETE" },
  );
}
