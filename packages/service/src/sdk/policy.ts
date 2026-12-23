import type { PolicyV1 } from "./types.ts";

// PolicyV1 allows safe integers only. Sort object keys and preserve array order.
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
      : item,
  );
}

export async function hashPolicy(policy: PolicyV1): Promise<string> {
  const bytes = new TextEncoder().encode("nanofetch:policy:v1" + canonicalJson(policy));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return "0x" + Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
}
