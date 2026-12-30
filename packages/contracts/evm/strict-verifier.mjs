// gnark v0.16.5 writes precompile results over the inputs. Check the length
// before reading that memory. A call to a missing precompile succeeds with no data.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function strictVerifier(source) {
  const msm = "success := and(success, staticcall(gas(), PRECOMPILE_BLS12_G1MSM, f, 0x320, f, 0x80))";
  const pairing = "success := and(success, mload(f))";
  if (
    source.split("staticcall(").length !== 4 ||
    source.split(msm).length !== 2 ||
    source.split(pairing).length !== 3 ||
    !["0x300", "0x600"].every((size) =>
      source.includes(`success := staticcall(gas(), PRECOMPILE_BLS12_PAIR, f, ${size}, f, 0x20)\n            ${pairing}`),
    )
  ) throw new Error("Unexpected gnark precompile calls. Review the verifier export.");
  return source
    .replace(msm, msm + "\n            success := and(success, eq(returndatasize(), 0x80))")
    .replaceAll(pairing, "success := and(success, and(eq(returndatasize(), 0x20), eq(mload(f), 1)))");
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(strictVerifier(readFileSync(0, "utf8")));
}
