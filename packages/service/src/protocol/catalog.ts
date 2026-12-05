import type { PolicyCatalogEntry } from "../types.ts";
import { BUNDLED_FEEDS, BUNDLED_MEASUREMENTS } from "./catalog.generated.ts";
import { resolveRequestAndHash, validateAndHashPolicy } from "./policy.ts";

let catalog: Promise<PolicyCatalogEntry[]> | undefined;

export function getPolicyCatalog(): Promise<PolicyCatalogEntry[]> {
  catalog ??= Promise.all(BUNDLED_FEEDS.map(async (bundled) => {
    const { policy, policyHash } = await validateAndHashPolicy(bundled);
    const { requestHash } = await resolveRequestAndHash(policy);
    const [venue = "", market = "", pair = "", priceType = ""] = policy.name.split("-");
    return {
      name: policy.name,
      venue,
      market,
      pair,
      priceType,
      feedId: policy.feedId,
      policyHash,
      requestHash,
      method: policy.request.method,
      url: policy.request.url,
      timeMode: policy.time.mode,
      output: policy.output,
      policy,
    };
  }));
  return catalog;
}

export async function findFeedByName(name: string): Promise<PolicyCatalogEntry | undefined> {
  return (await getPolicyCatalog()).find((entry) => entry.name === name);
}

export async function findFeedByPolicyHash(hash: string): Promise<PolicyCatalogEntry | undefined> {
  return (await getPolicyCatalog()).find((entry) => entry.policyHash === hash);
}

export function getMeasurements() {
  return BUNDLED_MEASUREMENTS.Measurements;
}
