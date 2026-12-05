// Call inside a Web Worker after initializing the ProveKit WASM thread pool.
// The consumer supplies the key digest and the seven public inputs independently.
function hex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function prepareVerifier(Verifier, keyBytes, trustedKeySha256) {
  const key = Uint8Array.from(keyBytes);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", key));
  if (hex(digest) !== trustedKeySha256) {
    throw new Error("Unexpected ProveKit verification key");
  }
  const verifier = new Verifier(key);
  return {
    verify(proofBytes, expectedFields) {
      // Use one private copy for both operations, including when the caller uses shared memory.
      const bytes = Uint8Array.from(proofBytes);
      const fields = JSON.parse(new TextDecoder().decode(bytes)).public_inputs;
      if (!Array.isArray(fields) || fields.length !== 7 || expectedFields.length !== 7) {
        throw new Error("Expected seven NanoFetch public inputs");
      }
      for (let i = 0; i < fields.length; i++) {
        const value = fields[i];
        if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
          throw new Error("Invalid public field encoding");
        }
        // Arkworks serializes BN254 field elements as 32 little-endian bytes.
        const actual = BigInt("0x" + value.match(/../g).reverse().join(""));
        if (typeof expectedFields[i] !== "bigint" || actual !== expectedFields[i]) {
          throw new Error("Proof and expected statement differ");
        }
      }
      verifier.verifyBytes(bytes);
    },
    free() {
      verifier.free();
    },
  };
}

// Run in a Web Worker with the Go statement module and the ProveKit WASM module loaded.
// Keep one instance per trusted release. A full response primes the certificate cache.
export async function createObservationVerifier(Verifier, manifestBytes, trustedDigest, loadKey) {
  const manifest = Uint8Array.from(manifestBytes);
  const digest = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", manifest)));
  if (digest !== trustedDigest) throw new Error("Unexpected proof release");
  const { id, keys } = JSON.parse(new TextDecoder().decode(manifest));
  if (id !== "nitro-observation-v2-p384-spartan-whir-1") throw new Error("Unsupported proof release");
  const prepared = new Map();
  const verifiedLinks = new Set();
  async function key(name) {
    if (!prepared.has(name)) {
      const promise = Promise.resolve().then(async () => prepareVerifier(Verifier, await loadKey(name), keys[name]));
      prepared.set(name, promise);
      try { await promise; } catch (error) { prepared.delete(name); throw error; }
    }
    return prepared.get(name);
  }
  function decodeProof(encoded) {
    if (typeof encoded !== "string" || encoded.length > 2800000) throw new Error("Invalid proof size");
    return Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
  }
  return {
    async verify(response, trust) {
      if (response.profileId !== id || response.protocolVersion !== 2 || response.evidenceKind !== "zk-nitro-v2" ||
          response.chainVkSha256 !== keys.chain) throw new Error("Unexpected proof profile");
      const name = ["leaf-feed", "observation"].find((n) => keys[n] === response.observationVkSha256);
      if (!name) throw new Error("Untrusted observation key");
      const evidenceJSON = JSON.stringify(response.rawEvidence);
      const trustJSON = JSON.stringify(trust);
      const derived = globalThis.nanofetchStatement(evidenceJSON, trustJSON);
      if (derived.error) throw new Error(derived.error);
      const { summary, observation, links, leafBindingHash } = JSON.parse(derived.json);
      if (response.chainLinks.length !== links.length) throw new Error("Invalid certificate chain length");
      (await key(name)).verify(decodeProof(response.observationProof), observation.map(BigInt));
      for (const [i, fields] of links.entries()) {
        const link = response.chainLinks[i];
        const cacheKey = fields.join(",");
        if (link.cached === true && !link.proof) {
          if (!verifiedLinks.has(cacheKey)) throw new Error("Missing verified certificate proof");
        } else {
          (await key("chain")).verify(decodeProof(link.proof), fields.map(BigInt));
          if (verifiedLinks.size >= 256) verifiedLinks.delete(verifiedLinks.values().next().value);
          verifiedLinks.add(cacheKey);
        }
      }
      // A slow key download or verification can exhaust the caller's freshness window.
      const final = globalThis.nanofetchStatement(evidenceJSON, trustJSON);
      if (final.error) throw new Error(final.error);
      // Return only values derived from verified evidence. Use the binding in knownChainStates.
      return { observation: summary, leafBindingHash };
    },
    async free() {
      for (const verifier of prepared.values()) (await verifier).free();
      prepared.clear();
      verifiedLinks.clear();
    },
  };
}
