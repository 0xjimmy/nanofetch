import { describe, expect, it } from "vitest";
import { BUNDLED_FEEDS } from "../src/protocol/catalog.generated.ts";
import { bytesToHex, observationStatement, parseProof, publicFields } from "../src/protocol/index.ts";
import { VARIANT_CONFIG } from "../src/config/variant.generated.ts";
import { verifyObservationLocally } from "../web/src/lib/verification/verify-core.ts";
import { fixtureFor, vectors } from "./proof-fixture.ts";

describe("browser statement", () => {
  for (const vector of vectors)
    it("encodes " + vector.feedId, async () => {
      const e = fixtureFor(vector),
        policy = BUNDLED_FEEDS.find((p) => p.feedId === vector.feedId)!;
      const input = {
        policy,
        evidence: e,
        expectedChallenge: publicFields(e).challenge,
        expectedCaHash: VARIANT_CONFIG.trustedCaHashes[0]!,
      };
      const { digest } = await observationStatement(e, policy, input.expectedCaHash);
      expect(bytesToHex(digest)).toBe(vector.statementHash);
      expect((await verifyObservationLocally(input, async () => false)).ok).toBe(false);
      expect(
        (await verifyObservationLocally({ ...input, expectedChallenge: "00".repeat(32) }, async () => true)).ok,
      ).toBe(false);
      expect(
        (
          await verifyObservationLocally(
            input,
            async (_proof, hash) => bytesToHex(hash) === vector.statementHash,
          )
        ).ok,
      ).toBe(true);
      expect(() => parseProof({ ...e, chainValidUntilMs: "0" + e.chainValidUntilMs })).toThrow();
      expect(() => parseProof({ ...e, rawEvidence: {} })).toThrow();
    });
});
