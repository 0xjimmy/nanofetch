import type { ServiceStore } from "../store/interface.ts";
import type { FeedPolicy, ProverObserveEnvelope } from "../types.ts";

export const ZK_EVIDENCE = "zk-nitro-v2";
export const BB_PROFILE = "nitro-observation-v2-p384-ultrahonk-evm-1";
export const ZK_MAX_AGE_MS = 360_000;
export const ZK_UPSTREAM_TIMEOUT_MS = 360_000;
const MAX_PROOF_BYTES = 1 << 20;
const MAX_HINTS = 16;

interface ChainStatement {
  inStateHash: string;
  outStateHash: string;
  isLeaf: boolean;
  validFromMs: number;
  validUntilMs: number;
}

interface ChainLink extends ChainStatement {
  cached: boolean;
  proof?: string;
}

export interface BbEvidence extends ProverObserveEnvelope {
  evidenceKind: typeof ZK_EVIDENCE;
  profileId: typeof BB_PROFILE;
  protocolVersion: 2;
  observationVkSha256: string;
  chainVkSha256: string;
  policyHash: string;
  resultHash: string;
  leafBindingHash: string;
  observationPayload: string;
  observationProof: string;
  chainLinks: ChainLink[];
  observedAtMs: number;
  validFromMs: number;
  validUntilMs: number;
  observation: Record<string, unknown>;
  rawEvidence: { evidenceKind: "raw-nitro-v2"; canonicalPayload: string; attestationDoc: string };
}

export interface BbVerification {
  evidence: BbEvidence;
  policy: FeedPolicy;
  caHash: string;
  challenge: string;
  historical?: boolean;
}

type Verify = (request: BbVerification, signal?: AbortSignal) => Promise<void>;
export type VerifierHealth = { ok: boolean; error?: string };
type HealthCheck = (signal?: AbortSignal) => Promise<VerifierHealth>;

export interface KeyPins {
  observationVkSha256: string;
  chainVkSha256: string;
}

export class BbCacheMiss extends Error {}
export class BbProofRejected extends Error {}
export class BbVerifierUnavailable extends Error {}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function digest(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) throw new TypeError(`Invalid ${label}.`);
  return value;
}

function time(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new TypeError("Invalid proof time.");
  return value;
}

function base64(value: unknown, limit = MAX_PROOF_BYTES): string {
  if (typeof value !== "string" || !value.length || value.length > Math.ceil(limit / 3) * 4
    || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new TypeError("Invalid or oversized proof bytes.");
  }
  return value;
}

function decodeBytes(value: string): Uint8Array<ArrayBuffer> {
  const decoded = atob(value);
  if (decoded.length > MAX_PROOF_BYTES) throw new TypeError("Oversized chain proof.");
  return Uint8Array.from(decoded, (byte) => byte.charCodeAt(0));
}

function encodeBytes(value: Uint8Array): string {
  let decoded = "";
  for (const byte of value) decoded += String.fromCharCode(byte);
  return btoa(decoded);
}

function parseLink(value: unknown): ChainLink {
  if (!record(value) || typeof value["isLeaf"] !== "boolean" || typeof value["cached"] !== "boolean") {
    throw new TypeError("Malformed certificate proof link.");
  }
  if (value["cached"] && value["proof"] !== undefined) throw new TypeError("A cached link must omit its proof bytes.");
  return {
    inStateHash: digest(value["inStateHash"], "input state"),
    outStateHash: digest(value["outStateHash"], "output state"),
    isLeaf: value["isLeaf"],
    validFromMs: time(value["validFromMs"]),
    validUntilMs: time(value["validUntilMs"]),
    cached: value["cached"],
    ...(value["cached"] ? {} : { proof: base64(value["proof"]) }),
  };
}

function matches(link: ChainStatement, stored: Record<string, unknown>): boolean {
  return link.inStateHash === stored["inStateHash"] && link.outStateHash === stored["outStateHash"]
    && link.isLeaf === stored["isLeaf"] && link.validFromMs === stored["validFromMs"]
    && link.validUntilMs === stored["validUntilMs"];
}

export function parseBbEvidence(value: unknown, pins: KeyPins): BbEvidence {
  if (!record(value) || value["evidenceKind"] !== ZK_EVIDENCE || value["profileId"] !== BB_PROFILE
    || value["protocolVersion"] !== 2 || value["observationVkSha256"] !== pins.observationVkSha256
    || value["chainVkSha256"] !== pins.chainVkSha256) throw new TypeError("Unexpected proof profile or key pins.");
  const raw = value["rawEvidence"];
  const observation = value["observation"];
  const links: unknown = value["chainLinks"];
  if (!record(raw) || raw["evidenceKind"] !== "raw-nitro-v2" || !record(observation)
    || !Array.isArray(links) || links.length !== 4) throw new TypeError("An observation needs Nitro evidence and four chain links.");
  const chainLinks = links.map(parseLink);
  const observedAtMs = time(value["observedAtMs"]);
  const validFromMs = time(value["validFromMs"]);
  const validUntilMs = time(value["validUntilMs"]);
  const leafBindingHash = digest(value["leafBindingHash"], "leaf binding");
  if (observedAtMs < validFromMs || observedAtMs > validUntilMs || observedAtMs === 0
    || chainLinks.some((link, i) => link.isLeaf !== (i === chainLinks.length - 1)
      || (i > 0 && chainLinks[i - 1]?.outStateHash !== link.inStateHash)
      || (i > 0 && link.cached && !chainLinks[i - 1]?.cached))
    || chainLinks.at(-1)?.outStateHash !== leafBindingHash) {
    throw new TypeError("Certificate chain statements are inconsistent.");
  }
  return {
    evidenceKind: ZK_EVIDENCE, profileId: BB_PROFILE, protocolVersion: 2,
    ...pins, observedAtMs, validFromMs, validUntilMs, leafBindingHash, chainLinks, observation,
    policyHash: digest(value["policyHash"], "proof policy hash"),
    resultHash: digest(value["resultHash"], "proof result hash"),
    observationPayload: base64(value["observationPayload"], 384),
    observationProof: base64(value["observationProof"]),
    rawEvidence: {
      evidenceKind: "raw-nitro-v2",
      canonicalPayload: base64(raw["canonicalPayload"], 384),
      attestationDoc: base64(raw["attestationDoc"], 24 * 1024),
    },
  };
}

export class BbProofs {
  readonly cacheNamespace: string;
  readonly health: HealthCheck;
  readonly verify: Verify;
  private readonly pins: KeyPins;

  constructor(pins: KeyPins, verify: Verify, health?: HealthCheck) {
    this.verify = verify;
    this.pins = {
      observationVkSha256: digest(pins.observationVkSha256, "observation verification key pin"),
      chainVkSha256: digest(pins.chainVkSha256, "chain verification key pin"),
    };
    this.cacheNamespace = `${BB_PROFILE}:${this.pins.chainVkSha256}`;
    this.health = health ?? (async () => ({ ok: true }));
  }

  async hints(store: ServiceStore, nowMs: number): Promise<string[]> {
    const entries = await store.listCacheEntries(this.cacheNamespace, nowMs);
    return entries.sort((a, b) => Number(b.meta["isLeaf"] === true) - Number(a.meta["isLeaf"] === true)
      || b.validUntilMs - a.validUntilMs).slice(0, MAX_HINTS).map(({ cacheKey }) => digest(cacheKey, "cache key"));
  }

  parse(value: unknown): BbEvidence {
    return parseBbEvidence(value, this.pins);
  }

  async complete(value: unknown, store: ServiceStore, nowMs: number) {
    const evidence = this.parse(value);
    const reused = evidence.chainLinks.filter(({ cached }) => cached).length;
    if (reused === 0) return { evidence, reused };
    try {
      const entries = new Map((await store.listCacheEntries(this.cacheNamespace, nowMs)).map((entry) => [entry.cacheKey, entry]));
      evidence.chainLinks = await Promise.all(evidence.chainLinks.map(async (link) => {
        if (!link.cached) return link;
        const entry = entries.get(link.outStateHash);
        if (!entry || !matches(link, entry.meta)) throw new BbCacheMiss("The cached link statement does not match.");
        const bytes = await store.getCacheBlob(entry.r2Key);
        if (!bytes?.length || bytes.length > MAX_PROOF_BYTES) throw new BbCacheMiss("The cached proof is unavailable.");
        return { ...link, cached: false, proof: encodeBytes(bytes) };
      }));
    } catch (error) {
      throw new BbCacheMiss("Could not restore the certificate prefix.", { cause: error });
    }
    return { evidence, reused };
  }

  // Call only after verifying the complete, self-contained proof.
  async cacheVerified(evidence: BbEvidence, store: ServiceStore, nowMs: number): Promise<void> {
    if (evidence.validUntilMs <= nowMs) return;
    // A leaf exposes the validity intersection. Use it as a conservative expiry
    // for the intermediate proofs, whose public time fields are zero.
    await Promise.all(evidence.chainLinks.map(async ({ proof, cached, ...statement }) => {
      if (cached || proof === undefined) throw new Error("Cannot cache an incomplete proof.");
      const blob = decodeBytes(proof);
      const proofHash = new Uint8Array(await crypto.subtle.digest("SHA-256", blob));
      const blobId = Array.from(proofHash, (byte) => byte.toString(16).padStart(2, "0")).join("");
      await store.upsertCacheEntry({
        profileId: this.cacheNamespace,
        cacheKey: statement.outStateHash,
        validUntilMs: evidence.validUntilMs,
        r2Key: `bb-chain/${this.pins.chainVkSha256}/${statement.outStateHash}/${blobId}`,
        meta: { ...statement },
      }, blob);
    }));
  }
}

export function httpBbProofs(config: {
  url: string; token: string; observationVkSha256: string; chainVkSha256: string; allowLoopback?: boolean;
}): BbProofs {
  const base = new URL(config.url);
  const local = config.allowLoopback && ["127.0.0.1", "[::1]", "localhost"].includes(base.hostname);
  if ((base.protocol !== "https:" && !(local && base.protocol === "http:"))
    || base.username || base.password || base.hash || base.search || !config.token.trim()) {
    throw new Error("Configure an authenticated HTTPS proof verifier, or a loopback verifier for local development.");
  }
  const basePath = base.pathname.replace(/\/+$/, "");
  const verifyEndpoint = new URL(base);
  verifyEndpoint.pathname = basePath + "/verify";
  const healthEndpoint = new URL(base);
  healthEndpoint.pathname = basePath + "/health";

  const checkHealth: HealthCheck = async (signal) => {
    const deadline = AbortSignal.timeout(5_000);
    try {
      const response = await fetch(healthEndpoint, {
        method: "GET",
        headers: { Authorization: `Bearer ${config.token}`, Accept: "application/json" },
        signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
        redirect: "manual",
      });
      if (!response.ok) {
        await response.body?.cancel();
        return { ok: false, error: `The native proof verifier returned HTTP ${response.status}.` };
      }
      const result: unknown = await response.json();
      if (!record(result) || result["ok"] !== true) {
        return { ok: false, error: "The native proof verifier reported unhealthy status." };
      }
      return { ok: true };
    } catch {
      return { ok: false, error: "The native proof verifier is unavailable." };
    }
  };

  return new BbProofs(config, async (request, signal) => {
    const deadline = AbortSignal.timeout(25_000);
    let response: Response;
    try {
      response = await fetch(verifyEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.token}` },
        body: JSON.stringify(request),
        signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
        redirect: "manual",
      });
    } catch (error) {
      throw new BbVerifierUnavailable("The native proof verifier is unavailable.", { cause: error });
    }
    if (response.status === 422) {
      await response.body?.cancel();
      throw new BbProofRejected("The native verifier rejected the ZK observation.");
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new BbVerifierUnavailable("The native proof verifier is unavailable.");
    }
    let result: unknown;
    try {
      result = await response.json();
    } catch (error) {
      throw new BbVerifierUnavailable("The native proof verifier returned an invalid response.", { cause: error });
    }
    if (!record(result) || result["verified"] !== true || result["observedAtMs"] !== request.evidence.observedAtMs) {
      throw new BbProofRejected("The native verifier did not authenticate the observation.");
    }
  }, checkHealth);
}
