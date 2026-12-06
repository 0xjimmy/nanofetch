import { verifyObservationLocally } from "../../../service/web/src/lib/verification/verify-core.ts";

async function measure() {
  const request = await (await fetch("/request.json")).json();
  const run = async (expected, input = request) => {
    const start = performance.now();
    const result = await verifyObservationLocally(input);
    if (result.ok !== expected) throw Error(result.error ?? "Invalid proof accepted.");
    return performance.now() - start;
  };
  const start = performance.now();
  const cold = await run(true);
  const ready = performance.getEntriesByName("nanofetch-verifier-ready")[0].startTime;
  const resources = performance
    .getEntriesByType("resource")
    .filter((r) => new URL(r.name).pathname.startsWith("/proof/"));
  const fetched = Math.max(...resources.map((r) => r.responseEnd));
  const warm = [];
  for (let i = 0; i < 100; i++) warm.push(await run(true));
  warm.sort((a, b) => a - b);
  for (const offset of [0, 64, 192, 256, 320]) {
    const bytes = Uint8Array.from(atob(request.evidence.proof), (c) => c.charCodeAt(0));
    bytes.fill(255, offset, offset + 32);
    await run(false, {
      ...request,
      evidence: { ...request.evidence, proof: btoa(String.fromCharCode(...bytes)) },
    });
  }
  const bytes = Uint8Array.from(atob(request.evidence.publicPayload), (c) => c.charCodeAt(0));
  bytes[bytes.length - 1] ^= 1;
  await run(false, {
    ...request,
    evidence: { ...request.evidence, publicPayload: btoa(String.fromCharCode(...bytes)) },
  });
  return {
    userAgent: navigator.userAgent,
    crossOriginIsolated,
    downloadMs: fetched - start,
    initializationMs: ready - fetched,
    firstVerificationMs: start + cold - ready,
    coldTotalMs: cold,
    warmP50Ms: warm[49],
    warmP95Ms: warm[94],
    resources: resources.map((r) => ({
      name: new URL(r.name).pathname,
      encoded: r.encodedBodySize,
      decoded: r.decodedBodySize,
    })),
    invalidRejected: 6,
  };
}
measure()
  .then((result) => postMessage(result))
  .catch((error) => postMessage({ error: String(error) }));
