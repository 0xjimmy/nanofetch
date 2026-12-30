import { hexToBytes } from "@noble/curves/utils.js";
import { bls12_381 as bls } from "@noble/curves/bls12-381.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { slh_dsa_sha2_128s } from "@noble/post-quantum/slh-dsa.js";
import observation from "../../docs/examples/observation.json" with { type: "json" };

type Suite = {
  keygen(): { secretKey: Uint8Array; publicKey: Uint8Array };
  sign(message: Uint8Array, secret: Uint8Array): Uint8Array;
  verify(signature: Uint8Array, message: Uint8Array, key: Uint8Array): boolean;
};

// Noble serializes each uncompressed Fp2 coordinate as c1 || c0.
// EIP-2537 uses c0 || c1 and a 16-byte zero prefix for every field.
function fields(bytes: Uint8Array, count: 2 | 4, encode: boolean) {
  const output = new Uint8Array(count * (encode ? 64 : 48));
  if (bytes.length !== count * (encode ? 48 : 64)) throw Error("Wrong point length");
  for (let i = 0; i < count; i++) {
    const raw = (count === 4 ? i ^ 1 : i) * 48;
    const padded = i * 64 + 16;
    if (encode) output.set(bytes.subarray(raw, raw + 48), padded);
    else {
      if (bytes.subarray(padded - 16, padded).some(Boolean)) throw Error("Nonzero padding");
      output.set(bytes.subarray(padded, padded + 48), raw);
    }
  }
  return output;
}

const short = bls.shortSignatures;
const domain = "BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_";
export const g1: Suite = {
  keygen() {
    const { secretKey, publicKey } = short.keygen();
    return { secretKey, publicKey: fields(publicKey.toBytes(false), 4, true) };
  },
  sign(message, secret) {
    return fields(short.sign(short.hash(message, domain), secret).toBytes(false), 2, true);
  },
  verify(signature, message, key) {
    const sig = bls.G1.Point.fromBytes(fields(signature, 2, false));
    const pk = bls.G2.Point.fromBytes(fields(key, 4, false));
    return short.verify(sig, short.hash(message, domain), pk);
  },
};

const recoverable: Suite = {
  keygen: () => secp256k1.keygen(),
  sign: (message, secret) => secp256k1.sign(message, secret, { format: "recovered", prehash: false }),
  verify(signature, message, key) {
    const recovered = secp256k1.recoverPublicKey(signature, message, { prehash: false });
    return recovered.length === key.length && recovered.every((byte, i) => key[i] === byte);
  },
};

const suites: Record<string, Suite[]> = {
  "bls-g1": [g1],
  "secp256k1-recover": [recoverable],
  ed25519: [ed25519],
  "ml-dsa-44": [ml_dsa44],
  "slh-dsa-sha2-128s": [slh_dsa_sha2_128s],
  "bls-g1+slh-dsa-sha2-128s": [g1, slh_dsa_sha2_128s],
};

// Benchmark the signature operations only. No key or signature leaves this run.
export function benchmark() {
  const message = hexToBytes(observation.expected.message.slice(2));
  const changed = message.slice();
  changed[0] ^= 1;
  const rows = ["suite,sample,keygen_ms,sign_ms,verify_ms,key_bytes,signature_bytes,receipt_bytes"];
  for (const [name, parts] of Object.entries(suites)) {
    for (let sample = 0; sample <= 5; sample++) {
      const start = performance.now();
      const keys = parts.map(part => part.keygen());
      try {
        const generated = performance.now();
        const signatures = parts.map((part, i) => part.sign(message, keys[i].secretKey));
        const signed = performance.now();
        const accepted = parts.every((part, i) => part.verify(signatures[i], message, keys[i].publicKey));
        const verified = performance.now();
        if (!accepted || parts.some((part, i) => part.verify(signatures[i], changed, keys[i].publicKey))) {
          throw Error(`Unexpected verification result for ${name}`);
        }
        const times = [generated - start, signed - generated, verified - signed].map(ms => ms.toFixed(3));
        const keyBytes = keys.reduce((n, key) => n + key.publicKey.length, 0);
        const signatureBytes = signatures.reduce((n, sig) => n + sig.length, 0);
        rows.push([name, sample, ...times, keyBytes, signatureBytes, 48 + signatureBytes].join(","));
      } finally {
        for (const key of keys) key.secretKey.fill(0);
      }
    }
  }
  return rows.join("\n");
}

if (import.meta.main) console.log(benchmark());
