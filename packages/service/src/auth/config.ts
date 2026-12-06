import { Auth } from "@auth/core";
import type { AuthConfig } from "@auth/core";
import type { Adapter } from "@auth/core/adapters";
import Passkey from "@auth/core/providers/passkey";
import Resend from "@auth/core/providers/resend";

export interface AdminAuthOptions {
  adapter: Adapter;
  secret: string;
  adminEmails: string[];
  emailFrom: string;
  sendEmail?: (message: { from: string; to: string; subject: string; text: string }) => Promise<unknown>;
  resendApiKey?: string;
  adminApiToken?: string;
  brandName?: string;
  sandbox?: boolean;
  onSandboxMagicLink?: (entry: { email: string; url: string; createdAtMs: number }) => void;
}

export interface AdminSession {
  email: string;
  userId?: string;
  via: "authjs" | "api-token";
}

function timingSafeTextEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const left = enc.encode(a);
  const right = enc.encode(b);
  if (left.byteLength !== right.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < left.byteLength; i++) diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  return diff === 0;
}

export function normalizeAdminEmails(emails: readonly string[]): Set<string> {
  return new Set(
    emails.map((email) => email.trim().toLowerCase()).filter((email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)),
  );
}

export function buildAuthConfig(options: AdminAuthOptions): AuthConfig {
  const allowed = normalizeAdminEmails(options.adminEmails);
  const brandName = options.brandName || "NanoFetch";

  const emailProvider = Resend({
    id: "email",
    name: "Email",
    ...(options.resendApiKey ? { apiKey: options.resendApiKey } : {}),
    from: options.emailFrom || `${brandName} Admin <no-reply@localhost>`,
    async sendVerificationRequest({ identifier, url, provider }) {
      const normalized = identifier.trim().toLowerCase();
      if (!allowed.has(normalized)) {
        // Reject non-allowlisted email addresses before dispatching outbound mail.
        throw new Error("This email address is not authorized for admin access.");
      }
      if (!options.sandbox && !options.emailFrom.trim()) throw new Error("Configure a verified admin email sender.");
      if (options.sendEmail) {
        await options.sendEmail({
          from: options.emailFrom,
          to: normalized,
          subject: `Sign in to ${brandName} Admin`,
          text: `Open this link to sign in:\n\n${url}\n\nThis link expires in 24 hours.`,
        });
        return;
      }
      if (!options.resendApiKey?.trim()) {
        if (options.sandbox) {
          console.info(`[${brandName} Sandbox Admin Login] Magic link for ${normalized}: ${url}`);
          options.onSandboxMagicLink?.({ email: normalized, url, createdAtMs: Date.now() });
          return;
        }
        throw new Error("Configure the Cloudflare email binding or a Resend API key for admin sign-in.");
      }
      const { host } = new URL(url);
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${options.resendApiKey.trim()}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: provider.from,
          to: normalized,
          subject: `Sign in to ${brandName} Admin (${host})`,
          text: `Sign in to ${brandName} Admin at ${host}:\n\n${url}\n\nThis link expires in 24 hours.`,
          html: `<p>Sign in to <strong>${brandName} Admin</strong> (${host}):</p><p><a href="${url}">Open Admin Panel</a></p>`,
        }),
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new Error(`Resend API error (${response.status}): ${detail.slice(0, 200)}`);
      }
    },
  });

  const passkeyProvider = Passkey({
    name: `${brandName} Passkey`,
    enableConditionalUI: false,
    // Auth.js supplies the session user for enrollment. Anonymous callers can only authenticate.
    getUserInfo: async () => null,
  });

  return {
    adapter: options.adapter,
    secret: options.secret,
    trustHost: true,
    basePath: "/api/auth",
    session: { strategy: "database" },
    experimental: { enableWebAuthn: true },
    providers: [emailProvider, passkeyProvider],
    callbacks: {
      async signIn({ user, email }) {
        const candidate = (user?.email ?? "").trim().toLowerCase();
        if (!candidate || !allowed.has(candidate)) return false;
        // Verification requests are also checked in sendVerificationRequest above.
        void email;
        return true;
      },
      async session({ session, user }) {
        if (session.user && user?.id) {
          session.user.id = user.id;
        }
        return session;
      },
    },
  };
}

export async function handleAuthRequest(request: Request, options: AdminAuthOptions): Promise<Response> {
  return Auth(request, buildAuthConfig(options));
}

export async function resolveAdminSession(
  request: Request,
  options: AdminAuthOptions,
): Promise<AdminSession | null> {
  const allowed = normalizeAdminEmails(options.adminEmails);

  const authHeader = request.headers.get("Authorization") ?? "";
  const bearer = /^Bearer\s+(.+)$/i.exec(authHeader)?.[1]?.trim();
  if (bearer && options.adminApiToken?.trim()) {
    if (timingSafeTextEqual(bearer, options.adminApiToken.trim())) {
      return {
        email: [...allowed][0] ?? "admin-token@local",
        via: "api-token",
      };
    }
    return null;
  }

  const cookie = request.headers.get("Cookie");
  if (!cookie) return null;

  const url = new URL(request.url);
  const sessionReq = new Request(`${url.origin}/api/auth/session`, {
    method: "GET",
    headers: { Cookie: cookie },
  });
  const res = await Auth(sessionReq, buildAuthConfig(options));
  if (!res.ok) return null;
  const payload = await res.json().catch(() => null) as { user?: { id?: string; email?: string } } | null;
  const email = payload?.user?.email?.trim().toLowerCase();
  if (!email || !allowed.has(email)) return null;
  return {
    email,
    ...(payload?.user?.id ? { userId: payload.user.id } : {}),
    via: "authjs",
  };
}
