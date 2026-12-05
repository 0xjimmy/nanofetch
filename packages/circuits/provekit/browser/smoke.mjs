import { prepareVerifier } from "./verify.mjs";

async function expectFailure(name, operation) {
  try {
    await operation();
  } catch {
    return;
  }
  throw new Error(name + " passed unexpectedly");
}

// Run in a Web Worker. Supply an independently trusted key digest and statement.
export async function testVerifier(Verifier, key, digest, proof, fields) {
  const wrongDigest = (digest[0] === "0" ? "1" : "0") + digest.slice(1);
  await expectFailure("Wrong key", () => prepareVerifier(Verifier, key, wrongDigest));
  const start = performance.now();
  const verifier = await prepareVerifier(Verifier, key, digest);
  const prepareMs = Math.round(performance.now() - start);
  const times = [];
  const verify = () => {
    const start = performance.now();
    verifier.verify(proof, fields);
    times.push(Math.round(performance.now() - start));
  };
  try {
    verify();
    const changedFields = [...fields];
    changedFields[0] ^= 1n;
    await expectFailure("Wrong expected statement", () => verifier.verify(proof, changedFields));

    const json = JSON.parse(new TextDecoder().decode(proof));
    const original = json.public_inputs[0];
    const changedByte = (parseInt(original.slice(0, 2), 16) ^ 1).toString(16).padStart(2, "0");
    json.public_inputs[0] = changedByte + original.slice(2);
    const encode = () => new TextEncoder().encode(JSON.stringify(json));
    await expectFailure("Changed proof statement", () => verifier.verify(encode(), changedFields));

    json.public_inputs[0] = original;
    const transcript = json.whir_r1cs_proof.narg_string;
    json.whir_r1cs_proof.narg_string = (transcript[0] === "A" ? "B" : "A") + transcript.slice(1);
    await expectFailure("Changed proof transcript", () => verifier.verify(encode(), fields));
    verify();
    verify();
    return { prepareMs, verifyMs: times };
  } finally {
    verifier.free();
  }
}
