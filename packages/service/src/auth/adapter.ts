import type {
  Adapter,
  AdapterAccount,
  AdapterAuthenticator,
  AdapterSession,
  AdapterUser,
  VerificationToken,
} from "@auth/core/adapters";
import type { D1Database } from "@cloudflare/workers-types";

function toDateOrNull(ms: number | null | undefined): Date | null {
  return typeof ms === "number" && Number.isFinite(ms) ? new Date(ms) : null;
}

export function createMemoryAuthAdapter(): Adapter {
  const users = new Map<string, AdapterUser>();
  const accounts = new Map<string, AdapterAccount>();
  const sessions = new Map<string, AdapterSession>();
  const tokens = new Map<string, VerificationToken>();
  const authenticators = new Map<string, AdapterAuthenticator>();

  const accountKey = (provider: string, providerAccountId: string) => `${provider}:${providerAccountId}`;
  const tokenKey = (identifier: string, token: string) => `${identifier}:${token}`;

  return {
    async createUser(user) {
      const id = user.id || crypto.randomUUID();
      const created: AdapterUser = { ...user, id };
      users.set(id, created);
      return structuredClone(created);
    },
    async getUser(id) {
      const u = users.get(id);
      return u ? structuredClone(u) : null;
    },
    async getUserByEmail(email) {
      const lower = email.toLowerCase();
      for (const u of users.values()) {
        if (u.email?.toLowerCase() === lower) return structuredClone(u);
      }
      return null;
    },
    async getUserByAccount({ provider, providerAccountId }) {
      const acc = accounts.get(accountKey(provider, providerAccountId));
      if (!acc) return null;
      const u = users.get(acc.userId);
      return u ? structuredClone(u) : null;
    },
    async updateUser(user) {
      const existing = users.get(user.id);
      if (!existing) throw new Error(`Auth user ${user.id} not found`);
      const next: AdapterUser = { ...existing, ...user };
      users.set(user.id, next);
      return structuredClone(next);
    },
    async deleteUser(userId) {
      users.delete(userId);
      for (const [k, s] of sessions) if (s.userId === userId) sessions.delete(k);
      for (const [k, a] of accounts) if (a.userId === userId) accounts.delete(k);
      for (const [k, auth] of authenticators) if (auth.userId === userId) authenticators.delete(k);
    },
    async linkAccount(account) {
      accounts.set(accountKey(account.provider, account.providerAccountId), structuredClone(account));
      return account;
    },
    async unlinkAccount({ provider, providerAccountId }) {
      accounts.delete(accountKey(provider, providerAccountId));
    },
    async getAccount(providerAccountId, provider) {
      const acc = accounts.get(accountKey(provider, providerAccountId));
      return acc ? structuredClone(acc) : null;
    },
    async createSession(session) {
      sessions.set(session.sessionToken, structuredClone(session));
      return structuredClone(session);
    },
    async getSessionAndUser(sessionToken) {
      const session = sessions.get(sessionToken);
      if (!session) return null;
      const user = users.get(session.userId);
      if (!user) return null;
      return { session: structuredClone(session), user: structuredClone(user) };
    },
    async updateSession(session) {
      const existing = sessions.get(session.sessionToken);
      if (!existing) return null;
      const next: AdapterSession = { ...existing, ...session };
      sessions.set(session.sessionToken, next);
      return structuredClone(next);
    },
    async deleteSession(sessionToken) {
      sessions.delete(sessionToken);
    },
    async createVerificationToken(verificationToken) {
      tokens.set(tokenKey(verificationToken.identifier, verificationToken.token), structuredClone(verificationToken));
      return structuredClone(verificationToken);
    },
    async useVerificationToken({ identifier, token }) {
      const key = tokenKey(identifier, token);
      const found = tokens.get(key);
      if (!found) return null;
      tokens.delete(key);
      return structuredClone(found);
    },
    async getAuthenticator(credentialID) {
      const auth = authenticators.get(credentialID);
      return auth ? structuredClone(auth) : null;
    },
    async createAuthenticator(authenticator) {
      authenticators.set(authenticator.credentialID, structuredClone(authenticator));
      return structuredClone(authenticator);
    },
    async listAuthenticatorsByUserId(userId) {
      return [...authenticators.values()]
        .filter((a) => a.userId === userId)
        .map((a) => structuredClone(a));
    },
    async updateAuthenticatorCounter(credentialID, newCounter) {
      const existing = authenticators.get(credentialID);
      if (!existing) throw new Error(`Authenticator ${credentialID} not found`);
      const next: AdapterAuthenticator = { ...existing, counter: newCounter };
      authenticators.set(credentialID, next);
      return structuredClone(next);
    },
  };
}

interface UserRow {
  id: string;
  name: string | null;
  email: string;
  email_verified: number | null;
  image: string | null;
}

interface AccountRow {
  id: string;
  user_id: string;
  type: AdapterAccount["type"];
  provider: string;
  provider_account_id: string;
  refresh_token: string | null;
  access_token: string | null;
  expires_at: number | null;
  token_type: string | null;
  scope: string | null;
  id_token: string | null;
  session_state: string | null;
}

interface AuthenticatorRow {
  credential_id: string;
  user_id: string;
  provider_account_id: string;
  credential_public_key: string;
  counter: number;
  credential_device_type: string;
  credential_backed_up: number;
  transports: string | null;
}

function mapUser(row: UserRow): AdapterUser {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    emailVerified: toDateOrNull(row.email_verified),
    image: row.image,
  };
}

function mapAccount(row: AccountRow): AdapterAccount {
  return {
    userId: row.user_id,
    type: row.type,
    provider: row.provider,
    providerAccountId: row.provider_account_id,
    ...(row.refresh_token !== null ? { refresh_token: row.refresh_token } : {}),
    ...(row.access_token !== null ? { access_token: row.access_token } : {}),
    ...(row.expires_at !== null ? { expires_at: row.expires_at } : {}),
    ...(row.token_type !== null ? { token_type: row.token_type.toLowerCase() as Lowercase<string> } : {}),
    ...(row.scope !== null ? { scope: row.scope } : {}),
    ...(row.id_token !== null ? { id_token: row.id_token } : {}),
    ...(row.session_state !== null ? { session_state: row.session_state } : {}),
  };
}

function mapAuthenticator(row: AuthenticatorRow): AdapterAuthenticator {
  return {
    credentialID: row.credential_id,
    userId: row.user_id,
    providerAccountId: row.provider_account_id,
    credentialPublicKey: row.credential_public_key,
    counter: row.counter,
    credentialDeviceType: row.credential_device_type,
    credentialBackedUp: row.credential_backed_up !== 0,
    ...(row.transports !== null ? { transports: row.transports } : {}),
  };
}

export function createD1AuthAdapter(db: D1Database): Adapter {
  return {
    async createUser(user) {
      const id = user.id || crypto.randomUUID();
      await db.prepare(
        "INSERT INTO auth_users (id, name, email, email_verified, image) VALUES (?, ?, ?, ?, ?)",
      ).bind(
        id, user.name ?? null, user.email.toLowerCase(),
        user.emailVerified ? user.emailVerified.getTime() : null, user.image ?? null,
      ).run();
      return { ...user, id, email: user.email.toLowerCase() };
    },
    async getUser(id) {
      const row = await db.prepare("SELECT * FROM auth_users WHERE id = ?").bind(id).first<UserRow>();
      return row ? mapUser(row) : null;
    },
    async getUserByEmail(email) {
      const row = await db.prepare("SELECT * FROM auth_users WHERE lower(email) = lower(?)").bind(email).first<UserRow>();
      return row ? mapUser(row) : null;
    },
    async getUserByAccount({ provider, providerAccountId }) {
      const row = await db.prepare(`
        SELECT u.* FROM auth_users u
        INNER JOIN auth_accounts a ON a.user_id = u.id
        WHERE a.provider = ? AND a.provider_account_id = ?
      `).bind(provider, providerAccountId).first<UserRow>();
      return row ? mapUser(row) : null;
    },
    async updateUser(user) {
      const existing = await db.prepare("SELECT * FROM auth_users WHERE id = ?").bind(user.id).first<UserRow>();
      if (!existing) throw new Error(`Auth user ${user.id} not found`);
      const nextName = user.name !== undefined ? user.name : existing.name;
      const nextEmail = user.email !== undefined ? user.email.toLowerCase() : existing.email;
      const nextVerified = user.emailVerified !== undefined
        ? (user.emailVerified ? user.emailVerified.getTime() : null)
        : existing.email_verified;
      const nextImage = user.image !== undefined ? user.image : existing.image;
      await db.prepare(
        "UPDATE auth_users SET name = ?, email = ?, email_verified = ?, image = ? WHERE id = ?",
      ).bind(nextName ?? null, nextEmail, nextVerified, nextImage ?? null, user.id).run();
      return {
        id: user.id,
        name: nextName,
        email: nextEmail,
        emailVerified: toDateOrNull(nextVerified),
        image: nextImage,
      };
    },
    async deleteUser(userId) {
      await db.batch([
        db.prepare("DELETE FROM auth_sessions WHERE user_id = ?").bind(userId),
        db.prepare("DELETE FROM auth_accounts WHERE user_id = ?").bind(userId),
        db.prepare("DELETE FROM auth_authenticators WHERE user_id = ?").bind(userId),
        db.prepare("DELETE FROM auth_users WHERE id = ?").bind(userId),
      ]);
    },
    async linkAccount(account) {
      const id = crypto.randomUUID();
      await db.prepare(`
        INSERT INTO auth_accounts (
          id, user_id, type, provider, provider_account_id,
          refresh_token, access_token, expires_at, token_type, scope, id_token, session_state
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        id, account.userId, account.type, account.provider, account.providerAccountId,
        account.refresh_token ?? null, account.access_token ?? null, account.expires_at ?? null,
        account.token_type ?? null, account.scope ?? null, account.id_token ?? null,
        typeof account.session_state === "string" ? account.session_state : null,
      ).run();
      return account;
    },
    async unlinkAccount({ provider, providerAccountId }) {
      await db.prepare(
        "DELETE FROM auth_accounts WHERE provider = ? AND provider_account_id = ?",
      ).bind(provider, providerAccountId).run();
    },
    async getAccount(providerAccountId, provider) {
      const row = await db.prepare(
        "SELECT * FROM auth_accounts WHERE provider = ? AND provider_account_id = ?",
      ).bind(provider, providerAccountId).first<AccountRow>();
      return row ? mapAccount(row) : null;
    },
    async createSession(session) {
      await db.prepare(
        "INSERT INTO auth_sessions (session_token, user_id, expires) VALUES (?, ?, ?)",
      ).bind(session.sessionToken, session.userId, session.expires.getTime()).run();
      return session;
    },
    async getSessionAndUser(sessionToken) {
      const row = await db.prepare(`
        SELECT s.session_token, s.user_id, s.expires,
          u.id, u.name, u.email, u.email_verified, u.image
        FROM auth_sessions s
        INNER JOIN auth_users u ON u.id = s.user_id
        WHERE s.session_token = ?
      `).bind(sessionToken).first<UserRow & { session_token: string; user_id: string; expires: number }>();
      if (!row) return null;
      return {
        session: {
          sessionToken: row.session_token,
          userId: row.user_id,
          expires: new Date(row.expires),
        },
        user: mapUser(row),
      };
    },
    async updateSession(session) {
      const existing = await db.prepare(
        "SELECT session_token, user_id, expires FROM auth_sessions WHERE session_token = ?",
      ).bind(session.sessionToken).first<{ session_token: string; user_id: string; expires: number }>();
      if (!existing) return null;
      const nextExpires = session.expires ? session.expires.getTime() : existing.expires;
      const nextUserId = session.userId ?? existing.user_id;
      await db.prepare(
        "UPDATE auth_sessions SET user_id = ?, expires = ? WHERE session_token = ?",
      ).bind(nextUserId, nextExpires, session.sessionToken).run();
      return {
        sessionToken: session.sessionToken,
        userId: nextUserId,
        expires: new Date(nextExpires),
      };
    },
    async deleteSession(sessionToken) {
      await db.prepare("DELETE FROM auth_sessions WHERE session_token = ?").bind(sessionToken).run();
    },
    async createVerificationToken(vt) {
      await db.prepare(
        "INSERT OR REPLACE INTO auth_verification_tokens (identifier, token, expires) VALUES (?, ?, ?)",
      ).bind(vt.identifier.toLowerCase(), vt.token, vt.expires.getTime()).run();
      return { ...vt, identifier: vt.identifier.toLowerCase() };
    },
    async useVerificationToken({ identifier, token }) {
      const row = await db.prepare(
        "DELETE FROM auth_verification_tokens WHERE identifier = lower(?) AND token = ? RETURNING identifier, token, expires",
      ).bind(identifier, token).first<{ identifier: string; token: string; expires: number }>();
      if (!row) return null;
      return { identifier: row.identifier, token: row.token, expires: new Date(row.expires) };
    },
    async getAuthenticator(credentialID) {
      const row = await db.prepare(
        "SELECT * FROM auth_authenticators WHERE credential_id = ?",
      ).bind(credentialID).first<AuthenticatorRow>();
      return row ? mapAuthenticator(row) : null;
    },
    async createAuthenticator(auth) {
      await db.prepare(`
        INSERT INTO auth_authenticators (
          credential_id, user_id, provider_account_id, credential_public_key,
          counter, credential_device_type, credential_backed_up, transports
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        auth.credentialID, auth.userId, auth.providerAccountId, auth.credentialPublicKey,
        auth.counter, auth.credentialDeviceType, auth.credentialBackedUp ? 1 : 0,
        auth.transports ?? null,
      ).run();
      return auth;
    },
    async listAuthenticatorsByUserId(userId) {
      const { results } = await db.prepare(
        "SELECT * FROM auth_authenticators WHERE user_id = ?",
      ).bind(userId).all<AuthenticatorRow>();
      return results.map(mapAuthenticator);
    },
    async updateAuthenticatorCounter(credentialID, newCounter) {
      await db.prepare(
        "UPDATE auth_authenticators SET counter = ? WHERE credential_id = ?",
      ).bind(newCounter, credentialID).run();
      const updated = await db.prepare(
        "SELECT * FROM auth_authenticators WHERE credential_id = ?",
      ).bind(credentialID).first<AuthenticatorRow>();
      if (!updated) throw new Error(`Authenticator ${credentialID} not found`);
      return mapAuthenticator(updated);
    },
  };
}
