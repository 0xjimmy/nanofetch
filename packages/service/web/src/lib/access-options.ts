import type { ServiceHealthResponse } from "../../../src/types.ts";

export type AccessMode = "key" | "x402" | "mpp";

type AccessFlags = Pick<NonNullable<ServiceHealthResponse["auth"]>, "apiKeyEnabled" | "x402Enabled" | "mppEnabled">;

export function accessOptions(auth?: AccessFlags) {
  const methods: { value: AccessMode; label: string; enabled: boolean }[] = [
    { value: "key", label: "API key", enabled: auth?.apiKeyEnabled ?? true },
    { value: "x402", label: "x402", enabled: auth?.x402Enabled ?? true },
    { value: "mpp", label: "MPP", enabled: auth?.mppEnabled ?? true },
  ];
  return methods.filter((method) => method.enabled);
}

export function selectAccess<T extends { value: AccessMode }>(options: T[], value: string | null) {
  return options.find((option) => option.value === value)?.value ?? options[0]?.value;
}
