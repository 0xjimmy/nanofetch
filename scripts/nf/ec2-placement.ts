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
