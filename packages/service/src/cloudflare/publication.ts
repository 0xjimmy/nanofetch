import { canonicalJson, parseStrictJson, type SessionRecord } from "@nanofetch/sdk";
import { hexToBytes, sha256, stringToHex } from "viem";
import { readBoundedBytes, record } from "../routes/api/validation.ts";
import { archiveScope } from "./archive.ts";
import type { GatewayConfig, WorkerEnv } from "./config.ts";
import { verifierReady, verifyRegistration } from "./verifier.ts";

declare module "./config.ts" {
  interface WorkerEnv {
    NANOFETCH_REGISTRIES?: string;
    NANOFETCH_PUBLISHER?: { fetch(url: string, init: RequestInit): Promise<Response> };
  }
}

// A private service binding holds the chain credentials. Its idempotency key survives lost replies.
// It must recheck the registry even after confirmation and resubmit only after a confirmed loss.
export async function submitToRegistry(
  publisher: WorkerEnv["NANOFETCH_PUBLISHER"], scope: string, manifestDigest: string, session: SessionRecord, target: string,
) {
  if (!publisher) throw new Error("Missing chain publisher.");
  const id = sha256(stringToHex(canonicalJson([scope, target, session.keyHash])));
  const response = await publisher.fetch("https://publisher/register", {
    method: "POST", redirect: "manual", signal: AbortSignal.timeout(4000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id, target, manifestDigest, session }),
  });
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error("Publisher unavailable.");
  }
  const result = parseStrictJson(await readBoundedBytes(response, 2048));
  if (!record(result) || result.id !== id || result.target !== target ||
      result.keyHash !== session.keyHash || result.deploymentId !== session.deploymentId ||
      result.issuedAtMs !== session.issuedAtMs || result.expiresAtMs !== session.expiresAtMs ||
      (result.status !== "confirmed" && result.status !== "pending") ||
      typeof result.transaction !== "string" || !/^[a-zA-Z0-9]{1,128}$/.test(result.transaction)) {
    throw new Error("Publisher reply mismatch.");
  }
  return { status: result.status, transaction: result.transaction };
}

export async function reconcilePublications(env: WorkerEnv, config: GatewayConfig, session: SessionRecord) {
  if (!env.NANOFETCH_REGISTRIES) return true;
  const targets = parseStrictJson(env.NANOFETCH_REGISTRIES);
  const pool = config.pool;
  if (!Array.isArray(targets) || targets.length > 8 || !pool || !verifierReady(env, pool.manifestDigest) ||
      !await verifyRegistration(env, session)) return false;
  const scope = archiveScope(config);
  const results = await Promise.allSettled(targets.map(async target => {
    if (typeof target !== "string" || !/^(evm|solana):[^:]+:[^:]+$/.test(target)) return false;
    const [kind, network, registry] = target.split(":");
    const result = await submitToRegistry(env.NANOFETCH_PUBLISHER, scope, pool.manifestDigest, session, target).catch(() => null);
    // An existing entry proves the session times but does not identify the original transaction.
    const transaction = result?.transaction === "existing" ? null : result?.transaction ?? null;
    await env.SERVICE_DB.prepare(`INSERT INTO publications
      (scope, chain, registry, key_hash, status, transaction_id, failure)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope, chain, registry, key_hash) DO UPDATE SET status = excluded.status,
        transaction_id = COALESCE(excluded.transaction_id, transaction_id), failure = excluded.failure`)
      .bind(scope, kind + ":" + network, registry, hexToBytes(session.keyHash),
        result?.status ?? "failed", transaction, result ? null : "PUBLISHER_UNAVAILABLE").run();
    return result?.status === "confirmed";
  }));
  if (results.some(r => r.status === "rejected" || r.value !== true)) {
    console.warn("Registry confirmation outstanding", session.keyHash);
    return false;
  }
  return true;
}
