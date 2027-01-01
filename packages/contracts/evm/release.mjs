import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { concat, getAddress, Interface, id, zeroPadValue, keccak256, ZeroAddress, ZeroHash } from "ethers";
import solc from "solc";
import { strictVerifier } from "./strict-verifier.mjs";

export const scheme = "gnark-groth16-bls12381-pedersen1-v1";
export const schemeId = id(scheme);
export const verifierSources = ["src/BLS12381.sol", "src/SessionRegistry.sol", "src/IProofVerifier.sol",
  "src/GnarkGroth16VerifierAdapter.sol", "src/ISignatureVerifier.sol", "src/BLS12381Verifier.sol"];

function compileOutput(sources) {
  if (!solc.version().startsWith("0.8.30+")) throw new Error("Expected solc 0.8.30");
  const output = JSON.parse(solc.compile(JSON.stringify({
    language: "Solidity",
    sources,
    settings: {
      viaIR: true,
      optimizer: { enabled: true, runs: 200 },
      evmVersion: "osaka",
      outputSelection: { "*": { "": ["ast"], "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object", "evm.deployedBytecode.immutableReferences"] } },
    },
  })));
  for (const error of output.errors ?? []) throw new Error(error.formattedMessage);
  return output;
}

export function compile(sources) {
  return compileOutput(sources).contracts;
}

// solc leaves one placeholder per use of a constructor immutable in the runtime.
function adapterHash(output, gnark, gnarkCodeHash) {
  const file = "src/GnarkGroth16VerifierAdapter.sol";
  const name = "GnarkGroth16VerifierAdapter";
  const runtime = output.contracts[file][name].evm.deployedBytecode;
  const nodes = output.sources[file].ast.nodes.find(n => n.name === name).nodes;
  const code = Buffer.from(runtime.object, "hex");
  const values = new Map([["gnark", zeroPadValue(gnark, 32)], ["gnarkCodeHash", gnarkCodeHash]]);
  for (const [key, refs] of Object.entries(runtime.immutableReferences)) {
    const field = nodes.find(n => n.id === Number(key))?.name;
    const value = values.get(field);
    if (!value || refs.some(r => r.length !== 32)) throw new Error("Unexpected adapter immutable");
    for (const { start } of refs) code.write(value.slice(2), start, 32, "hex");
    values.delete(field);
  }
  if (values.size) throw new Error("Missing adapter immutable");
  return keccak256(code);
}

export function prepareEvmRelease({ dir, revoker, verifierAddress, adapterAddress }) {
  if (revoker === ZeroAddress || getAddress(revoker) !== revoker) throw new Error("Expected a nonzero checksummed revoker");
  const verifier = verifierAddress === undefined ? null : getAddress(verifierAddress);
  if (verifier === ZeroAddress) throw new Error("Zero verifier address");
  const adapter = adapterAddress === undefined ? null : getAddress(adapterAddress);
  if (adapter === ZeroAddress || (adapter && !verifier)) throw new Error("Invalid adapter or missing verifier");
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  const { collector, activation, proofs } = manifest;
  if (Object.hasOwn(manifest, "proof") === Object.hasOwn(manifest, "proofs") ||
      (proofs && Object.keys(proofs).length !== 1)) throw new Error("Ambiguous proof scheme");
  const proof = proofs ? proofs[scheme] : manifest.proof;
  if (proof?.scheme !== scheme) throw new Error("Unsupported proof scheme");
  const { deploymentId, maxSessionTtlSeconds: ttl } = collector;
  const { activeFromMs: from, retireAtMs: until } = activation;
  if (typeof deploymentId !== "string" || !/^0x[0-9a-f]{64}$/.test(deploymentId) || deploymentId === ZeroHash ||
      !Number.isSafeInteger(ttl) || ttl < 1 || ttl > 86400 ||
      !Number.isSafeInteger(from) || !Number.isSafeInteger(until) || from < 1 || from >= until) {
    throw new Error("Invalid deployment, TTL or activation interval");
  }
  function artifact(name) {
    const bytes = readFileSync(join(dir, name));
    if ("0x" + createHash("sha256").update(bytes).digest("hex") !== proof.artifacts[name]) {
      throw new Error("Invalid release digest for " + name);
    }
    return bytes;
  }
  if (artifact("compact.key").length !== 1440) throw new Error("Invalid compact key length");
  const sources = { "Verifier.sol": { content: strictVerifier(artifact("Verifier.sol").toString("utf8")) } };
  for (const file of verifierSources) {
    sources[file] = { content: readFileSync(new URL(file, import.meta.url), "utf8") };
  }
  const output = compileOutput(sources);
  const { contracts } = output;
  const { bytecode, deployedBytecode } = contracts["Verifier.sol"].Verifier.evm;
  const registry = contracts["src/SessionRegistry.sol"].SessionRegistry;
  const verifierBytecode = "0x" + bytecode.object;
  const verifierDeployedBytecode = "0x" + deployedBytecode.object;
  const verifierCodeHash = keccak256(verifierDeployedBytecode);
  const registryBytecode = "0x" + registry.evm.bytecode.object;
  const adapterContract = contracts["src/GnarkGroth16VerifierAdapter.sol"].GnarkGroth16VerifierAdapter;
  const adapterDeployData = verifier && concat(["0x" + adapterContract.evm.bytecode.object,
    new Interface(adapterContract.abi).encodeDeploy([verifier, verifierCodeHash])]);
  const adapterCodeHash = verifier && adapterHash(output, verifier, verifierCodeHash);
  const constructorArgs = [deploymentId, [[schemeId, adapter, adapterCodeHash]], ttl, from, until, revoker];
  const registryDeployData = adapter && concat([registryBytecode, new Interface(registry.abi).encodeDeploy(constructorArgs)]);
  return { verifierBytecode, verifierDeployedBytecode, verifierCodeHash, adapterDeployData, adapterCodeHash,
    registryBytecode, constructorArgs, registryDeployData };
}

if (import.meta.main) {
  const string = { type: "string" };
  const { values: { dir, revoker, verifier, adapter } } = parseArgs({ options: { dir: string, revoker: string, verifier: string, adapter: string } });
  console.log(JSON.stringify(prepareEvmRelease({ dir, revoker, verifierAddress: verifier, adapterAddress: adapter })));
}
