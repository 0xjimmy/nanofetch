import { readFileSync } from "node:fs";
import { bytesToHex, sha256, stringToHex } from "viem";
import { blsDescriptor, canonicalJson, GNARK, mlDsaDescriptor, ML_DSA, parseObservation, parseSession } from "../src/index.ts";
import vector from "../../tee/tests/vectors/dual-key-v1.json" with { type: "json" };
import { testManifest } from "./manifest-fixture.ts";

const fixture = (name: string) => bytesToHex(readFileSync(new URL("../../contracts/testdata/dual/" + name, import.meta.url)));
export function dualFixture() {
  const { body: { proof, session: { domains }, ...base }, pins } = testManifest(fixture("compact.key"));
  const body = {
    ...base, proofs: { [GNARK]: proof },
    session: { domains, keyBinding: "keyset-v1", sigSuites: [blsDescriptor, mlDsaDescriptor] },
    consumers: { ...base.consumers, stellar: [{ networkPassphrase: "test", contractId: "test", sigSuite: ML_DSA }] },
  };
  pins.manifestDigest = sha256(stringToHex(canonicalJson(body)));
  const session = parseSession({ ...vector.session, registrationProofs: { [GNARK]: fixture("proof.bin") } });
  return { body, pins, session, result: parseObservation(vector.result) };
}
