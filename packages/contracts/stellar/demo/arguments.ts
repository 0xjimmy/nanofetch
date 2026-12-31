import { Address, nativeToScVal, type xdr } from "@stellar/stellar-sdk";
import { randomBytes } from "node:crypto";
import { makeSession, prove } from "./session";

const u64 = (n: number) => nativeToScVal(n, { type: "u64" });
const bytes = (value: Uint8Array) => nativeToScVal(value, { type: "bytes" });

function record(fields: Record<string, xdr.ScVal>) {
  return nativeToScVal(new Map(Object.entries(fields)), { type: ["symbol", null] });
}

export function prepare(revoker: Address, now: number) {
  const s = makeSession(randomBytes(32), now - 120_000);
  const vector = prove([s.id]);
  const config = record({
    deployment_id: bytes(s.deployment),
    feed_id: bytes(s.feed),
    revoker: revoker.toScVal(),
    keyset_v1: nativeToScVal(true),
    max_ttl_seconds: nativeToScVal(86400, { type: "u32" }),
    trusted_from_ms: u64(s.issued),
    trusted_until_ms: u64(s.expires),
    max_request_duration_ms: u64(10_000),
    max_age_ms: u64(30_000),
    max_future_skew_ms: u64(1_000),
  });
  const times = record({ issued_at_ms: u64(s.issued), expires_at_ms: u64(s.expires) });
  function receipt(observed: number, tamper = false) {
    const signed = s.sign(observed);
    if (tamper) signed.payload[31] ^= 1;
    return [
      record({
        key_hash: bytes(s.keyHash),
        started_at_ms: u64(signed.started),
        observed_at_ms: u64(observed),
        payload: bytes(signed.payload),
      }),
      bytes(s.publicKey),
      bytes(signed.signature),
      bytes(s.sibling),
    ];
  }
  return {
    constructorArgs: [config, bytes(vector.subarray(0, 1440))],
    register: [bytes(s.keyHash), times, bytes(vector.subarray(1440))],
    receipt,
  };
}
