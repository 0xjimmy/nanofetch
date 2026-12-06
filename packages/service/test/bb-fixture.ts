import { readFileSync } from "node:fs";
import { BB_PROFILE, BbProofs, ZK_EVIDENCE } from "../src/prover/zk.ts";
import type { BbEvidence } from "../src/prover/zk.ts";

export const pinnedKeys = { observationVkSha256: "a".repeat(64), chainVkSha256: "b".repeat(64) };
export const testProofs = () => new BbProofs(pinnedKeys, async () => {});

const raw = JSON.parse(readFileSync(new URL("../../tee/verify/testdata/nitro-v2.json", import.meta.url), "utf8"));
const states = Array.from({ length: 5 }, (_, i) => String(i + 1).repeat(64));
const from = 1796434200000;
const until = 1796436000000;

export const zkFixture: BbEvidence = {
  evidenceKind: ZK_EVIDENCE, profileId: BB_PROFILE, protocolVersion: 2, ...pinnedKeys,
  policyHash: "c".repeat(64), resultHash: "d".repeat(64), leafBindingHash: states[4]!,
  observedAtMs: 1796434290163, validFromMs: from, validUntilMs: until,
  observationPayload: "AQ==", observationProof: "AQ==", rawEvidence: raw, observation: {},
  chainLinks: states.slice(0, 4).map((state, i) => ({
    inStateHash: state, outStateHash: states[i + 1]!, isLeaf: i === 3,
    validFromMs: i === 3 ? from : 0, validUntilMs: i === 3 ? until : 0,
    proof: "Ag==", cached: false,
  })),
};

export function cachedZkFixture(): BbEvidence {
  return {
    ...zkFixture, chainLinks: zkFixture.chainLinks.map(({ proof: _proof, ...state }) => ({ ...state, cached: true })),
  };
}
