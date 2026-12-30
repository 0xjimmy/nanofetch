import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { isIPv4 } from "node:net";

export type Request = {
  headers?: Record<string, string | undefined> | null;
  multiValueHeaders?: Record<string, string[]> | null;
  body?: string | null;
  isBase64Encoded?: boolean;
};

export function header(event: Request, name: string) {
  const singles = Object.entries(event.headers ?? {}).filter(([key]) => key.toLowerCase() === name);
  const multi = Object.entries(event.multiValueHeaders ?? {}).filter(([key]) => key.toLowerCase() === name);
  const value = singles[0]?.[1];
  if (singles.length !== 1 || typeof value !== "string") return;
  if (multi.length && (multi.length !== 1 || multi[0]?.[1].length !== 1 || multi[0][1][0] !== value)) return;
  return value;
}

export function authorized(event: Request, token: string) {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(header(event, "authorization") ?? ""), digest("Bearer " + token));
}

export function response(statusCode: number, value: object | string) {
  return {
    statusCode,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    body: typeof value === "string" ? value : JSON.stringify(value),
  };
}

export function objectBody(event: Request, maxBytes: number): Record<string, unknown> | undefined {
  const type = header(event, "content-type");
  if (type && !/^application\/json(?:;\s*charset=utf-8)?$/i.test(type)) return;
  if (event.isBase64Encoded || typeof event.body !== "string" || Buffer.byteLength(event.body) > maxBytes) return;
  try {
    const value: unknown = JSON.parse(event.body);
    if (value && typeof value === "object" && !Array.isArray(value)) return { ...value };
  } catch {
    return;
  }
}

export function isJobId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

export function isManifest(value: unknown): value is string {
  return typeof value === "string" && /^0x[0-9a-f]{64}$/.test(value);
}

export function isPrivateHost(ip: string | undefined): ip is string {
  if (!ip || !isIPv4(ip) || !ip.startsWith("10.42.1.")) return false;
  const host = Number(ip.slice("10.42.1.".length));
  return host >= 4 && host < 255;
}

// The launch template assigns this address to one prover at a time.
export const proverIp = "10.42.1.20";
const ticketLifetimeMs = 60_000;

function signature(payload: string, secret: string) {
  return createHmac("sha256", secret).update("nanofetch/prover/v1/" + payload).digest("base64url");
}

export function issueTicket(secret: string, manifestDigest: string, jobId: string, deadline: number) {
  const expires = Math.min(Date.now() + ticketLifetimeMs, deadline);
  const payload = Buffer.from(JSON.stringify({ ip: proverIp, jobId, manifestDigest, expires })).toString("base64url");
  return payload + "." + signature(payload, secret);
}

export function verifyTicket(ticket: string | undefined, secret: string, manifestDigest: string) {
  if (!ticket || ticket.length > 512 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(ticket)) return;
  const payload = ticket.slice(0, -44);
  if (!timingSafeEqual(Buffer.from(ticket.slice(-43)), Buffer.from(signature(payload, secret)))) return;
  const data = objectBody({ body: Buffer.from(payload, "base64url").toString("utf8") }, 512);
  const now = Date.now();
  if (data?.ip !== proverIp || data.manifestDigest !== manifestDigest || !isJobId(data.jobId) ||
      typeof data.expires !== "number" || !Number.isSafeInteger(data.expires) ||
      data.expires <= now || data.expires > now + ticketLifetimeMs) return;
  return { ip: data.ip, jobId: data.jobId };
}
