import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { concat, getAddress, Interface, keccak256, ZeroAddress, ZeroHash } from "ethers";
import solc from "solc";
import { strictVerifier } from "./strict-verifier.mjs";

export function compile(sources) {
  if (!solc.version().startsWith("0.8.30+")) throw new Error("Expected solc 0.8.30");
  const output = JSON.parse(solc.compile(JSON.stringify({
    language: "Solidity",
    sources,
    settings: {
      viaIR: true,
      optimizer: { enabled: true, runs: 200 },
      evmVersion: "osaka",
      outputSelection: { "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object"] } },
    },
  })));
  for (const error of output.errors ?? []) throw new Error(error.formattedMessage);
  return output.contracts;
}

export function prepareEvmRelease({ dir, revoker, verifierAddress }) {
  if (revoker === ZeroAddress || getAddress(revoker) !== revoker) throw new Error("Expected a nonzero checksummed revoker");
  const verifier = verifierAddress === undefined ? null : getAddress(verifierAddress);
  if (verifier === ZeroAddress) throw new Error("Zero verifier address");
  const { collector, activation, proof } = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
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
  for (const file of ["src/BLS12381.sol", "src/SessionRegistry.sol"]) {
    sources[file] = { content: readFileSync(new URL(file, import.meta.url), "utf8") };
  }
  const contracts = compile(sources);
  const { bytecode, deployedBytecode } = contracts["Verifier.sol"].Verifier.evm;
  const registry = contracts["src/SessionRegistry.sol"].SessionRegistry;
  const verifierBytecode = "0x" + bytecode.object;
  const verifierDeployedBytecode = "0x" + deployedBytecode.object;
  const verifierCodeHash = keccak256(verifierDeployedBytecode);
  const registryBytecode = "0x" + registry.evm.bytecode.object;
  const constructorArgs = [deploymentId, verifier, verifierCodeHash, ttl, from, until, revoker];
  const registryDeployData = verifier && concat([registryBytecode, new Interface(registry.abi).encodeDeploy(constructorArgs)]);
  return { verifierBytecode, verifierDeployedBytecode, verifierCodeHash, registryBytecode, constructorArgs, registryDeployData };
}

if (import.meta.main) {
  const string = { type: "string" };
  const { values: { dir, revoker, verifier } } = parseArgs({ options: { dir: string, revoker: string, verifier: string } });
  console.log(JSON.stringify(prepareEvmRelease({ dir, revoker, verifierAddress: verifier })));
}
