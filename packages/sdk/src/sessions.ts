import { concatHex, isHash, keccak256, numberToHex, sha256, stringToHex, type Hash, type Hex } from "viem";
import { createProofVerifier, validProofEncoding, validPublicKey } from "./crypto.ts";
import { assertParsedManifest, parseManifest, type VerifierManifest } from "./manifest.ts";
import type { SessionRecord } from "./index.ts";

export function digest(tag: "register" | "spec" | "feed" | "receipt", ...parts: Hex[]): Hash {
  return sha256(concatHex([stringToHex("nanofetch:" + tag + ":v1"), ...parts]));
}

export function u64(n: number) {
  return numberToHex(n, { size: 8 });
}

export function sessionId(s: SessionRecord) {
  if (!isHash(s.deploymentId) || !isHash(s.keyHash) ||
      !Number.isSafeInteger(s.issuedAtMs) || s.issuedAtMs < 1 ||
      !Number.isSafeInteger(s.expiresAtMs) || s.expiresAtMs <= s.issuedAtMs) throw new Error("Invalid session fields.");
  return digest("register", s.deploymentId, s.keyHash, u64(s.issuedAtMs), u64(s.expiresAtMs));
}

export type RegistryTarget =
  | { kind: "evm"; chainId: number; registryAddress: Hex }
  | { kind: "solana"; cluster: string; programId: string };

export function registryPin(manifest: VerifierManifest, target: RegistryTarget) {
  assertParsedManifest(manifest);
  const { evm, solana } = manifest.consumers;
  if (target.kind === "evm") {
    const matches = evm.filter(p => p.chainId === target.chainId && p.registryAddress === target.registryAddress);
    if (matches.length === 1) return { kind: target.kind, ...matches[0]! } as const;
  } else if (target.kind === "solana") {
    const matches = solana.filter(p => p.cluster === target.cluster && p.programId === target.programId);
    if (matches.length === 1) return { kind: target.kind, ...matches[0]! } as const;
  }
  throw new Error("Unpinned or ambiguous registry.");
}

export type RegistryPin = ReturnType<typeof registryPin>;
export interface RegistryEntry {
  issuedAtMs: number;
  expiresAtMs: number;
  /** Recheck the pinned chain's confirmation policy, including loss of finality. */
  isConfirmed(): boolean;
}

export interface TrustedRegistry {
  target: RegistryTarget;
  lookup(pin: RegistryPin, deploymentId: Hash, keyHash: Hash): Promise<RegistryEntry | undefined>;
}

export function allowed(manifest: VerifierManifest, keyHash: Hash, time: number) {
  const { activation, collector, offline } = manifest;
  return time >= activation.activeFromMs && time < activation.retireAtMs &&
    (activation.distrustFromMs === undefined || time < activation.distrustFromMs) &&
    !offline.revokedKeys.some(r => r.keyHash === keyHash && time >= r.effectiveCutoffMs) &&
    !offline.revokedReleases.some(r => r.releaseTag === collector.releaseTag && time >= r.effectiveCutoffMs);
}

function validSession(m: VerifierManifest, s: SessionRecord) {
  const { issuedAtMs, expiresAtMs, publicKey } = s;
  const ttl = expiresAtMs - issuedAtMs;
  return s.deploymentId === m.collector.deploymentId &&
    Number.isSafeInteger(issuedAtMs) && issuedAtMs > 0 && Number.isSafeInteger(expiresAtMs) &&
    ttl > 0 && ttl % 1000 === 0 && ttl / 1000 <= m.collector.maxSessionTtlSeconds &&
    allowed(m, s.keyHash, issuedAtMs) && validPublicKey(publicKey) && keccak256(publicKey) === s.keyHash;
}

function confirmed(entry: RegistryEntry) {
  try { return entry.isConfirmed() === true; } catch { return false; }
}

interface Cached {
  session: Readonly<SessionRecord>;
  entry?: RegistryEntry;
}

const trusted = new WeakSet<VerifierTrust>();
export function assertTrust(trust: VerifierTrust) {
  if (!trusted.has(trust)) throw new Error("Use createVerifierTrust with authenticated pins.");
}

export interface VerifierTrust {
  readonly manifest: VerifierManifest;
  readonly manifestDigest: Hash;
  verifyRegistration(session: SessionRecord): boolean;
  verifyLocalProof(session: SessionRecord): boolean;
  resolveSession(keyHash: Hash, fetchSession: (hash: Hash) => Promise<SessionRecord>): Promise<Readonly<SessionRecord>>;
}

// Each context owns its key, manifest, confirmation source and bounded cache.
// A registry entry never crosses into a local-only verifier.
export function createVerifierTrust(
  body: unknown, pins: Parameters<typeof parseManifest>[1], registry?: TrustedRegistry,
): VerifierTrust {
  const manifest = parseManifest(body, pins);
  const checkProof = createProofVerifier(manifest.compactKey);
  const remote = registry && {
    pin: Object.freeze(registryPin(manifest, registry.target)),
    lookup: registry.lookup.bind(registry),
  };
  const cache = new Map<Hash, Cached>();
  function remember(value: Cached) {
    cache.delete(value.session.keyHash);
    if (cache.size >= 128) cache.delete(cache.keys().next().value!);
    cache.set(value.session.keyHash, value);
    return value.session;
  }
  function cached(hash: Hash) {
    const item = cache.get(hash);
    if (!item?.entry) return item;
    if (confirmed(item.entry) && item.session.issuedAtMs === item.entry.issuedAtMs &&
        item.session.expiresAtMs === item.entry.expiresAtMs) return item;
    cache.delete(hash);
    return undefined;
  }
  function verifyRegistration(input: SessionRecord, localOnly = false) {
    const s = Object.freeze({ ...input });
    const hit = cached(s.keyHash);
    const old = hit?.session;
    if (old && (!localOnly || !hit.entry) &&
        s.deploymentId === old.deploymentId && s.publicKey === old.publicKey &&
        s.issuedAtMs === old.issuedAtMs && s.expiresAtMs === old.expiresAtMs &&
        s.registrationProof === old.registrationProof) return true;
    if (!s.registrationProof || !validSession(manifest, s) || !checkProof(sessionId(s), s.registrationProof)) return false;
    remember({ session: s });
    return true;
  }
  async function resolveSession(keyHash: Hash, fetchSession: (hash: Hash) => Promise<SessionRecord>) {
    if (!isHash(keyHash)) throw new Error("INVALID_KEY");
    const hit = cached(keyHash);
    if (hit) return hit.session;
    const session = Object.freeze({ ...await fetchSession(keyHash) });
    if (session.keyHash !== keyHash || !validSession(manifest, session)) throw new Error("INVALID_SESSION");
    // A confirmed entry replaces the pairing check only. Require a complete wire record.
    if (!session.registrationProof) throw new Error("MISSING_REGISTRATION_PROOF");
    if (!/^0x[0-9a-f]{1152}$/.test(session.registrationProof)) throw new Error("INVALID_REGISTRATION_PROOF");
    if (remote) {
      let entry;
      try { entry = await remote.lookup(remote.pin, session.deploymentId, keyHash); }
      catch { /* A registry outage requires local verification. */ }
      if (entry && confirmed(entry)) {
        if (entry.issuedAtMs !== session.issuedAtMs || entry.expiresAtMs !== session.expiresAtMs) {
          throw new Error("REGISTRY_CONFLICT");
        }
        if (!validProofEncoding(session.registrationProof)) throw new Error("INVALID_REGISTRATION_PROOF");
        return remember({ session, entry });
      }
    }
    if (!checkProof(sessionId(session), session.registrationProof)) throw new Error("INVALID_REGISTRATION_PROOF");
    return remember({ session });
  }
  const trust = Object.freeze({ manifest, manifestDigest: manifest.manifestDigest, verifyRegistration, resolveSession,
    verifyLocalProof: (session: SessionRecord) => verifyRegistration(session, true),
  });
  trusted.add(trust);
  return trust;
}

export function resolveSession(trust: VerifierTrust, keyHash: Hash, fetchSession: (hash: Hash) => Promise<SessionRecord>) {
  assertTrust(trust);
  return trust.resolveSession(keyHash, fetchSession);
}
