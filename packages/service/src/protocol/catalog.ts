import type { ServiceStore } from "../store/interface.ts";
import type { FeedPolicy, PolicyCatalogEntry } from "../types.ts";
import { BUNDLED_FEEDS, BUNDLED_MEASUREMENTS } from "./catalog.generated.ts";
import { resolveRequestAndHash, validateAndHashPolicy } from "./policy.ts";

let catalog: Promise<PolicyCatalogEntry[]> | undefined;

export async function toPolicyCatalogEntry(
  rawPolicy: FeedPolicy,
  meta?: { enabled?: boolean; source?: "bundled" | "custom" },
): Promise<PolicyCatalogEntry> {
  const { policy, policyHash } = await validateAndHashPolicy(rawPolicy);
  const { requestHash } = await resolveRequestAndHash(policy);
  const parts = policy.name.split("-");
  const venue = parts[0] ?? policy.name;
  const market = parts.length >= 4 ? (parts[1] ?? "") : "";
  const pair = parts.length >= 4 ? (parts[2] ?? "") : "";
  const priceType = parts.length >= 4 ? parts.slice(3).join("-") : (parts.slice(1).join("-") || "custom");
  return {
    name: policy.name,
    venue,
    market,
    pair,
    priceType,
    ...(policy.description ? { description: policy.description } : {}),
    enabled: meta?.enabled ?? true,
    source: meta?.source ?? "bundled",
    feedId: policy.feedId,
    policyHash,
    requestHash,
    method: policy.request.method,
    url: policy.request.url,
    timeMode: policy.time.mode,
    output: policy.output,
    policy,
  };
}

export function getPolicyCatalog(): Promise<PolicyCatalogEntry[]> {
  catalog ??= Promise.all(
    BUNDLED_FEEDS.map((bundled) => toPolicyCatalogEntry(bundled, { enabled: true, source: "bundled" })),
  );
  return catalog;
}

/**
 * Merges bundled catalog policies with admin-managed dynamic overrides in D1/MemoryStore.
 * Admin overrides can add new policies, update existing ones, or disable bundled feeds.
 */
export async function getEffectivePolicyCatalog(
  store?: ServiceStore,
  options?: { includeDisabled?: boolean },
): Promise<PolicyCatalogEntry[]> {
  const base = await getPolicyCatalog();
  if (!store) return base;
  const managed = await store.listManagedPolicies();
  if (managed.length === 0) return base;

  const merged = new Map<string, PolicyCatalogEntry>();
  for (const entry of base) merged.set(entry.name, entry);
  for (const record of managed) {
    const entry = await toPolicyCatalogEntry(record.policy, {
      enabled: record.enabled,
      source: record.source,
    });
    merged.set(entry.name, entry);
  }
  const all = [...merged.values()].sort((a, b) => a.name.localeCompare(b.name));
  return options?.includeDisabled ? all : all.filter((entry) => entry.enabled !== false);
}

export async function findFeedByName(
  name: string,
  store?: ServiceStore,
): Promise<PolicyCatalogEntry | undefined> {
  return (await getEffectivePolicyCatalog(store)).find((entry) => entry.name === name);
}

export async function findFeedByPolicyHash(
  hash: string,
  store?: ServiceStore,
): Promise<PolicyCatalogEntry | undefined> {
  return (await getEffectivePolicyCatalog(store, { includeDisabled: true })).find(
    (entry) => entry.policyHash === hash,
  );
}

export function getMeasurements() {
  return BUNDLED_MEASUREMENTS.Measurements;
}
