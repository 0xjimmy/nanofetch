import { parseStrictJson } from "./policy-json.ts";
import type { Product } from "./access.ts";

export interface PurchaseRequest {
  readonly idempotencyKey: string;
  readonly url: string;
  readonly product: Product;
  readonly body?: string;
}

type Credential = string | Promise<string>;

export type PaymentAdapter =
  | { method: "api"; authorize: (request: PurchaseRequest) => Credential }
  | {
    method: "x402" | "mpp";
    authorize: (request: PurchaseRequest & { challenge: string }) => Credential;
    onReceipt?: (request: PurchaseRequest & { receipt: string }) => void | Promise<void>;
  };

export class NanoFetchError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.name = "NanoFetchError";
  }
}

export type RequestFetch = (url: URL, init: RequestInit) => Promise<Response>;

export async function send(requestFetch: RequestFetch, url: string, headers = new Headers(), body?: string) {
  try {
    return await requestFetch(new URL(url), {
      headers, redirect: "error", credentials: "omit",
      ...(body !== undefined && { method: "POST", body }),
    });
  } catch {
    throw new NanoFetchError(0, "NETWORK_ERROR", "Request failed.");
  }
}

async function authorize(headers: Headers, name: string, credential: () => Credential, prefix = "") {
  try {
    const value = await credential();
    if (typeof value !== "string" || !/^[!-~]+$/.test(value)) throw new Error();
    headers.set(name, prefix + value);
  } catch {
    throw new NanoFetchError(0, "AUTHORIZATION_FAILED", "Payment authorization failed.");
  }
}

export async function purchase(requestFetch: RequestFetch, request: PurchaseRequest, payment?: PaymentAdapter) {
  const { url, body, idempotencyKey } = request;
  if (!/^[!-~]{1,256}$/.test(idempotencyKey)) throw new Error("Invalid idempotency key.");
  const headers = new Headers({ "Idempotency-Key": idempotencyKey });
  if (body !== undefined) headers.set("Content-Type", "application/json");
  const submit = () => send(requestFetch, url, new Headers(headers), body);
  if (!payment) return submit();
  if (payment.method === "api") {
    await authorize(headers, "X-API-Key", () => payment.authorize({ ...request }));
    return submit();
  }

  const x402 = payment.method === "x402";
  let response = await submit();
  if (response.status === 402) {
    const challenge = response.headers.get(x402 ? "Payment-Required" : "WWW-Authenticate");
    if (!challenge) return response;
    try {
      if (x402) parseX402Challenge(challenge);
      else parseMppChallenge(challenge);
    } catch {
      // Preserve the gateway error if no usable challenge matches this adapter.
      return response;
    }
    await response.body?.cancel().catch(() => {});
    await authorize(headers, x402 ? "Payment-Signature" : "Authorization",
      () => payment.authorize({ ...request, challenge }), x402 ? "" : "Payment ");
    response = await submit();
  }
  const receipt = response.headers.get(x402 ? "Payment-Response" : "Payment-Receipt");
  if (response.ok && receipt && payment.onReceipt) {
    try {
      await payment.onReceipt({ ...request, receipt });
    } catch {
      throw new NanoFetchError(response.status, "RECEIPT_FAILED", "Payment receipt handling failed.");
    }
  }
  return response;
}

export interface X402Challenge extends Record<string, unknown> {
  x402Version: number;
  accepts: Record<string, unknown>[];
}

export interface MppChallenge {
  id: string;
  realm: string;
  method: string;
  intent: string;
  request: string;
  expires?: string;
  [parameter: string]: string | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function decodeHeader(method: "x402" | "mpp", header: string): Record<string, unknown> {
  try {
    const encoded = method === "mpp" ? header.replaceAll("-", "+").replaceAll("_", "/") : header;
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error();
    const binary = atob(encoded);
    const value = parseStrictJson(Uint8Array.from(binary, c => c.charCodeAt(0)));
    if (isRecord(value)) return value;
  } catch {
    // Do not expose payment data in a decoder error.
  }
  throw new Error(`Invalid ${method} payment header.`);
}

export function parseX402Challenge(header: string): X402Challenge {
  const data = decodeHeader("x402", header);
  const { x402Version, accepts } = data;
  if (typeof x402Version !== "number" || !Number.isSafeInteger(x402Version) || x402Version < 1 ||
      !Array.isArray(accepts) || !accepts.length || !accepts.every(isRecord) ||
      accepts.some(offer => !Object.keys(offer).length)) {
    throw new Error("Invalid x402 challenge.");
  }
  return { ...data, x402Version, accepts };
}

export function parseMppChallenge(header: string): MppChallenge {
  const scheme = /^Payment[ \t]+/i.exec(header);
  if (!scheme) throw new Error("Expected a Payment challenge.");
  const params = new Map<string, string>();
  const pair = /([a-zA-Z0-9_-]+)[ \t]*=[ \t]*"((?:[^"\\\x00-\x1f\x7f]|\\[ -~])*)"[ \t]*(?:,[ \t]*(?=.)|$)/y;
  let position = scheme[0].length;
  while (position < header.length) {
    pair.lastIndex = position;
    const match = pair.exec(header);
    if (!match) throw new Error("Invalid Payment parameter.");
    const key = match[1]!.toLowerCase();
    if (params.has(key)) throw new Error("Duplicate Payment parameter.");
    params.set(key, match[2]!.replace(/\\(.)/g, "$1"));
    position = pair.lastIndex;
  }
  const fields = Object.fromEntries(params);
  const { id, realm, method, intent, request } = fields;
  if (!id || !realm || !method || !intent || !request) throw new Error("Incomplete Payment challenge.");
  return { ...fields, id, realm, method, intent, request };
}

export function parsePaymentReceipt(method: "x402" | "mpp", header: string) {
  return decodeHeader(method, header);
}
