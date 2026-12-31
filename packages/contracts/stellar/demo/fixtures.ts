// Rebuild the public Rust test vectors. Test seeds are public, never funded.
import { makeSession, prove } from "./session";
import { mkdirSync } from "node:fs";
const deployment = Buffer.from("4333ef9a2b793716584c8c83792a68983fd791aab1973d5b3de64a8b1f09a880", "hex");
const fixture = (n: number) => makeSession(deployment, 1799999999000, new Uint8Array(32).fill(n));
const first = fixture(42);
const second = fixture(43);
const proofs = prove([first.id, first.singleId, second.id]);
const dir = import.meta.dir + "/../testdata";
mkdirSync(dir, { recursive: true });
await Bun.write(dir + "/sessions.bin", proofs);
await Bun.write(dir + "/siblings.bin", Buffer.concat([first.sibling, second.sibling]));
const receipt = first.sign(1800000059000);
await Bun.write(dir + "/bls.bin", Buffer.concat([first.blsKey, receipt.blsSig, first.leaf]));
