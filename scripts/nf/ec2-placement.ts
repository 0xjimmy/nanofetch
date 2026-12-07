export function nitroHostPolicy(stage: string | undefined, defaultIdleSeconds: number) {
  return stage === "production"
    ? { market: "on-demand", quotaCode: "L-1216C47A", idleSeconds: 0 } as const
    : { market: "spot", quotaCode: "L-34B43A08", idleSeconds: defaultIdleSeconds } as const;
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
