async function measure() {
  const start = performance.now();
  importScripts("./wasm_exec.js");
  const read = async (name) => new Uint8Array(await (await fetch(name)).arrayBuffer());
  const [wasm, key, digest, data] = await Promise.all(["verify.wasm", "compact.key", "digest.bin", "input.bin"].map(read));
  const fetched = performance.now();
  const proof = data.subarray(91);
  const go = new Go();
  const { instance } = await WebAssembly.instantiate(wasm, go.importObject);
  void go.run(instance);
  const keyDigest = new Uint8Array(await crypto.subtle.digest("SHA-256", key));
  if (!loadNanoFetchKey(key, keyDigest)) throw Error("Test key rejected");
  const initialized = performance.now();
  const check = () => {
    const before = performance.now();
    if (!verifyNanoFetchProof(proof, digest)) throw Error("Test proof rejected");
    return performance.now() - before;
  };
  const first = check();
  const warm = Array.from({ length: 100 }, check).sort((a,b) => a-b);
  for (const offset of [0,64,192,256,320]) {
    const bad = proof.slice();
    bad.fill(255,offset,offset+32);
    if (verifyNanoFetchProof(bad,digest)) throw Error("Invalid point accepted");
  }
  digest[0] ^= 1;
  if (verifyNanoFetchProof(proof,digest)) throw Error("Changed statement accepted");
  return {userAgent:navigator.userAgent,crossOriginIsolated,downloadMs:fetched-start,
    initializationMs:initialized-fetched,firstMs:first,warmP50Ms:warm[49],warmP95Ms:warm[94]};
}
measure().then(postMessage.bind(self)).catch(error => postMessage({error:String(error)}));
