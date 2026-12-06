import type { ObserveGatewayRequest } from "../../../src/types.ts";
import { isRecord } from "./api.ts";

export interface SavedPaymentAttempt {
  url: string;
  body: ObserveGatewayRequest;
  headers: Record<string, string>;
  jobId: string;
}

const ATTEMPT_STORAGE_KEY = "nanofetch:last-payment-attempt";
const SELECTOR_RE = /^0x[0-9a-f]{8}$/i;

export function parseCustomSelectors(raw: string | undefined): { valid: boolean; selectors: string[] } {
  const configured = raw?.split(",").map((item) => item.trim().toLowerCase()).filter(Boolean) ?? [];
  if (!configured.length) return { valid: true, selectors: [] };
  if (configured.some((selector) => !SELECTOR_RE.test(selector))) return { valid: false, selectors: [] };
  return { valid: true, selectors: configured };
}

export function loadSavedPaymentAttempt(): SavedPaymentAttempt | undefined {
  try {
    const raw = window.sessionStorage.getItem(ATTEMPT_STORAGE_KEY);
    if (!raw) return undefined;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || typeof parsed.url !== "string" || typeof parsed.jobId !== "string"
      || !isRecord(parsed.body) || !isRecord(parsed.headers)) {
      return undefined;
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed.headers)) {
      if (typeof v !== "string") return undefined;
      headers[k] = v;
    }
    return {
      url: parsed.url,
      body: parsed.body as ObserveGatewayRequest,
      headers,
      jobId: parsed.jobId,
    };
  } catch {
    return undefined;
  }
}

export function storeSavedPaymentAttempt(attempt: SavedPaymentAttempt | undefined): void {
  try {
    if (attempt) window.sessionStorage.setItem(ATTEMPT_STORAGE_KEY, JSON.stringify(attempt));
    else window.sessionStorage.removeItem(ATTEMPT_STORAGE_KEY);
  } catch {
    // Ignore restricted/unavailable storage environments.
  }
}
