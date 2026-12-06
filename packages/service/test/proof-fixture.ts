import { readFileSync } from "node:fs";
import { PROFILE_ID, Proofs, ZK_EVIDENCE } from "../src/prover/zk.ts";
import type { ProofEnvelope } from "../src/prover/zk.ts";
export const vectors = JSON.parse(readFileSync(new URL("../../circuits/statement/testdata/vectors.json",import.meta.url),"utf8")) as Array<{
 publicPayload:string;resultHash:string;statementHash:string;feedId:string;chainValidFromMs:string;chainValidUntilMs:string;
}>;
export const testProofs = () => new Proofs(async()=>{});
export function fixtureFor(v: typeof vectors[number]):ProofEnvelope {
  return {evidenceKind:ZK_EVIDENCE,profileId:PROFILE_ID,publicPayload:Buffer.from(v.publicPayload,"hex").toString("base64"),
    chainValidFromMs:v.chainValidFromMs,chainValidUntilMs:v.chainValidUntilMs,proof:Buffer.alloc(384,1).toString("base64")};
}
export const zkFixture=fixtureFor(vectors[0]!);
