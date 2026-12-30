import { readFileSync } from "node:fs";
import { parseSession } from "@nanofetch/sdk";
import { bytesToHex } from "viem";
import registration from "../../../docs/examples/registration.json";
import { testManifest } from "../../sdk/test/manifest-fixture.ts";

const fixture = (name: string) => bytesToHex(readFileSync(new URL("../../contracts/testdata/" + name, import.meta.url)));
export const { body, pins } = testManifest(fixture("compact.key"));
const proof = fixture("proof.bin");
export const session = parseSession({ ...registration.session, registrationProof: proof });
// Replace Ar with Krs. The points still decode but the proof equation fails.
export const badProof = { ...session, registrationProof: "0x" + proof.slice(578, 770) + proof.slice(194) };
