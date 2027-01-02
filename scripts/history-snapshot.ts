import { createVerifierTrust, GNARK } from "@nanofetch/sdk";
import { authenticateManifest } from "./nf/release.ts";

// Pin the archived release independently of the gateway and future live release rotations.
const manifestDigest = "0xacd2664e313c257f934414a7ccd4076ed7a4062795e9de8a00be5a0b5bb38fab";
const releaseAuthority = "0xe8e1f2fe74ebbcfa84fda566ea8f3096c314a4268e2556b4eeb90028bfe2505b";

export async function loadHistorySnapshot(origin = "https://nanofetch.dev") {
  const root = new URL("/trust/history/20270102T025601Z/", origin);
  async function download(name: string, limit: number) {
    const response = await fetch(new URL(name, root), { redirect: "error", signal: AbortSignal.timeout(15000) });
    if (!response.ok || !response.body) throw new Error("Cannot load history snapshot file " + name);
    const bytes = Buffer.alloc(limit);
    let size = 0;
    for await (const chunk of response.body) {
      if (size + chunk.length > limit) throw new Error("Oversized history snapshot file " + name);
      bytes.set(chunk, size);
      size += chunk.length;
    }
    return bytes.subarray(0, size);
  }
  const [raw, signature, key] = await Promise.all([
    download("manifest.json", 65536), download("manifest.sig", 64), download("compact.key", 1440),
  ]);
  const { body } = authenticateManifest(raw, signature, manifestDigest, releaseAuthority);
  const historyTrust = createVerifierTrust(body, {
    manifestDigest, releaseAuthority, compactKey: `0x${Buffer.from(key).toString("hex")}`,
  }, { proofScheme: GNARK });
  const { activeFromMs, retireAtMs, historicalIntervals } = historyTrust.manifest.activation;
  if (historicalIntervals?.length !== 1 || historicalIntervals[0].fromMs !== activeFromMs ||
      historicalIntervals[0].toMs !== retireAtMs) throw new Error("Unexpected snapshot interval.");
  return { historyTrust, from: activeFromMs, to: retireAtMs };
}
