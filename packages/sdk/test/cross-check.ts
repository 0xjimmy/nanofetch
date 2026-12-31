/// <reference types="bun" />
import { readFileSync } from "node:fs";
import { bytesToHex, keccak256 } from "viem";
import { GNARK, createProofVerifier, parseSession, sessionId, validPublicKey } from "../src/index.ts";

const [, , key, file, negativeFile] = process.argv;
if (!key || !file) throw new Error("Expected compact.key and session JSON paths.");
const check = createProofVerifier(bytesToHex(readFileSync(key)), GNARK);
function verify(input: unknown) {
  const session = parseSession(input);
  const id = sessionId(session);
  if (!session.publicKey || !validPublicKey(session.publicKey) || keccak256(session.publicKey) !== session.keyHash ||
      !session.registrationProof || !check(id, session.registrationProof)) throw new Error("Invalid registration.");
  return id;
}

console.log("Verified Groth16 transcript for", verify(JSON.parse(readFileSync(file, "utf8"))));
if (negativeFile) {
  const cases = Object.entries(JSON.parse(readFileSync(negativeFile, "utf8")));
  if (!cases.length) throw new Error("No negative cases.");
  for (const [name, input] of cases) {
    try { verify(input); } catch { continue; }
    throw new Error("Accepted invalid registration " + name);
  }
  console.log("Rejected", cases.length, "invalid registrations.");
}
