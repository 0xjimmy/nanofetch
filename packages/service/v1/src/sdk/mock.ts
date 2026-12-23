import type { PublicFeedValue } from "./types.ts";

export const mockKeyHash = "0x" + "ab".repeat(32);
export const mockDeploymentId = "0x" + "cd".repeat(32);
export const mockPublicKey = "0x" + "00".repeat(256);

// A transparent echo of the mock inputs. It provides no cryptographic authentication.
export function mockSignature(policyHash: string, result: PublicFeedValue & { startedAtMs: number }) {
  const time = (ms: number) => ms.toString(16).padStart(16, "0");
  return policyHash + time(result.startedAtMs) + time(result.observedAtMs) + result.payload.slice(2) + "00".repeat(16);
}
