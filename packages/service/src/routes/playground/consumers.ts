import type { Hash } from "@nanofetch/sdk";

// V1 has no deployed registry ABI yet. Leave the verifier hooks abstract so
// these templates cannot accept a receipt without a chain implementation.
export function consumerCode(policyHash: Hash, ageMs: number) {
  const bytes = policyHash.slice(2).match(/../g)!.map(byte => "0x" + byte);
  return {
    ts: `import { createPolicyVerifier, type Policy, type ObservationResult, type SessionRecord } from "@nanofetch/sdk";

export async function consume(
  policy: Policy, result: ObservationResult, session: SessionRecord, observedAfterMs: number,
) {
  const verifier = await createPolicyVerifier(policy);
  if (verifier.policyHash !== "${policyHash}") throw new Error("Unexpected policy");
  const check = verifier.verifyLive(result, session, {
    observedAfterMs, maxLiveAgeMs: ${ageMs},
  });
  if (!check.ok) throw new Error(check.error);
  return check.values;
}`,
    evm: `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

abstract contract Consumer {
    bytes32 constant POLICY = ${policyHash};
    uint64 constant MAX_AGE_MS = ${ageMs};
    uint64 public lastObservedMs;
    error Consumer__StaleOrReplayed();

    function consume(bytes calldata receipt, bytes calldata payload,
        bytes calldata publicKey) external {
        uint256 nowMs = block.timestamp * 1000;
        uint64 atMs = verifyLive(POLICY, receipt, payload, publicKey, nowMs);
        if (atMs <= lastObservedMs || atMs > nowMs ||
            nowMs - atMs >= MAX_AGE_MS) revert Consumer__StaleOrReplayed();
        lastObservedMs = atMs;
        applyVerified(payload);
    }

    // Implement with the pinned V1 verifier. Revert on any failed check.
    function verifyLive(bytes32 policy, bytes calldata receipt,
        bytes calldata payload, bytes calldata publicKey, uint256 nowMs)
        internal view virtual returns (uint64 observedAtMs);

    function applyVerified(bytes calldata payload) internal virtual;
}`,
    svm: `const POLICY: [u8; 32] = [
${[0, 8, 16, 24].map(i => "    " + bytes.slice(i, i + 8).join(", ") + ",").join("\n")}
];
const MAX_AGE_MS: u64 = ${ageMs};

// Implement inside the program using the pinned registry and Clock sysvar.
pub trait Consumer {
    // Return the signed observation time only after full V1 verification.
    fn verify_live(&self, policy: &[u8; 32], receipt: &[u8],
        payload: &[u8], public_key: &[u8], now_ms: u64) -> Result<u64, &'static str>;
    fn clock_ms(&self) -> Result<u64, &'static str>;
    fn last_observed_ms(&self) -> u64;
    fn apply_verified(&mut self, at_ms: u64, payload: &[u8]) -> Result<(), &'static str>;

    fn consume(&mut self, receipt: &[u8], payload: &[u8],
        public_key: &[u8]) -> Result<(), &'static str> {
        let now = self.clock_ms()?;
        let at = self.verify_live(&POLICY, receipt, payload, public_key, now)?;
        if at <= self.last_observed_ms() || at > now || now - at >= MAX_AGE_MS {
            return Err("Stale or replayed observation");
        }
        self.apply_verified(at, payload)
    }
}`,
  };
}

// Keep the signed payload separate. A chain adapter handles transaction framing.
export const chainInput = `import type { Hex } from "@nanofetch/sdk";
import { result, session } from "./observe";

if (session.keyHash !== result.keyHash) {
  throw new Error("Expected the matching V1 session");
}
function bytes(hex: Hex, length?: number) {
  if (!/^0x(?:[0-9a-f]{2})+$/.test(hex) ||
      (length !== undefined && hex.length !== 2 + 2 * length)) {
    throw new Error("Invalid field encoding");
  }
  return Uint8Array.from(hex.slice(2).match(/../g)!, b => parseInt(b, 16));
}

const receipt = new Uint8Array(176);
const times = new DataView(receipt.buffer);
receipt.set(bytes(result.keyHash, 32), 0);
times.setBigUint64(32, BigInt(result.startedAtMs), false);
times.setBigUint64(40, BigInt(result.observedAtMs), false);
receipt.set(bytes(result.signature, 128), 48);

export const input = {
  receipt,
  payload: bytes(result.payload),
  publicKey: bytes(session.publicKey, 256),
};`;
