export type HostMarket = "spot" | "on-demand";

export function nitroHostPolicy(
  _stage: string | undefined,
  defaultIdleSeconds: number,
  configuredMarket?: HostMarket,
) {
  const market: HostMarket = configuredMarket ?? "spot";
  return {
    market,
    quotaCode: market === "spot" ? "L-34B43A08" : "L-1216C47A",
    idleSeconds: defaultIdleSeconds,
  } as const;
}

export function selectNitroAvailabilityZone(
  instanceType: string,
  offeredZones: readonly string[],
  existingZone?: string,
): string {
  if (existingZone && offeredZones.includes(existingZone)) return existingZone;
  const first = offeredZones.toSorted()[0];
  if (!first) throw new Error(`No available Availability Zone offers ${instanceType} in this AWS region.`);
  return first;
}
