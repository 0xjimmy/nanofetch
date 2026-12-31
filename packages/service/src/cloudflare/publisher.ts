import {
  parseSession, parseStrictJson, registryAbi, sessionAddress, solanaBase58 as base58, submitRegistration, type Publisher,
} from "@nanofetch/sdk";
import {
  bytesToHex, decodeFunctionResult, encodeFunctionData, hexToBytes, isAddress, isHash, isHex, keccak256, numberToHex,
  type Address,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hash, readBoundedBytes, readJson, record } from "../routes/api/validation.ts";
import { resolveTrust, type VerifierEnv } from "./verifier.ts";

type Env = VerifierEnv & {
  PUBLISHER_TARGETS?: string;
  PUBLISHER_EVM_KEY?: string;
  PUBLISHER_SOLANA_KEY?: string;
  [key: `PUBLISHER_EVM_RPC_${string}` | `PUBLISHER_SOLANA_RPC_${string}`]: string | undefined;
};

function rpc(url: string | undefined) {
  if (!url || new URL(url).protocol !== "https:") throw new Error();
  const signal = AbortSignal.timeout(3500);
  return async (method: string, params: unknown[] = []) => {
    const response = await fetch(url, {
      method: "POST", redirect: "manual", signal, headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error();
    }
    const body = parseStrictJson(await readBoundedBytes(response, 4096));
    if (!record(body) || body.jsonrpc !== "2.0" || body.id !== 1 || "error" in body || !("result" in body)) throw new Error();
    return body.result;
  };
}

function quantity(value: unknown) {
  if (typeof value !== "string" || !/^0x(0|[1-9a-f][0-9a-f]{0,63})$/.test(value)) throw new Error();
  return BigInt(value);
}

function evm(env: Env, chainId: number, registryAddress: Address): Publisher {
  const call = rpc(env[`PUBLISHER_EVM_RPC_${chainId}`]);
  return {
    target: { kind: "evm", chainId, registryAddress },
    async read(pin, _, keyHash) {
      if (pin.kind !== "evm" || quantity(await call("eth_chainId")) !== BigInt(chainId)) throw new Error();
      const data = encodeFunctionData({ abi: registryAbi, functionName: "sessions", args: [keyHash] });
      const read = async (block: string) => {
        const result = await call("eth_call", [{ to: registryAddress, data }, block]);
        if (!isHex(result) || result.length !== 130) throw new Error();
        const [issued, expires] = decodeFunctionResult({ abi: registryAbi, functionName: "sessions", data: result });
        if (issued || expires) return { issuedAtMs: Number(issued), expiresAtMs: Number(expires) };
      };
      const entry = await read("latest");
      if (!entry || !pin.minConfirmations || pin.minConfirmations === 1) return entry;
      const height = quantity(await call("eth_blockNumber")) + 1n - BigInt(pin.minConfirmations);
      const prior = await read(numberToHex(height));
      if (prior?.issuedAtMs !== entry.issuedAtMs || prior.expiresAtMs !== entry.expiresAtMs) throw new Error();
      return entry;
    },
    async sign(tx) {
      const key = env.PUBLISHER_EVM_KEY;
      if (tx.kind !== "evm" || !key || !isHash(key)) throw new Error();
      const account = privateKeyToAccount(key);
      const { to, data } = tx;
      const [nonce, pending, gas, price, tip] = (await Promise.all([
        call("eth_getTransactionCount", [account.address, "latest"]),
        call("eth_getTransactionCount", [account.address, "pending"]),
        call("eth_estimateGas", [{ from: account.address, to, data }]),
        call("eth_gasPrice"), call("eth_maxPriorityFeePerGas"),
      ])).map(quantity);
      if (nonce !== pending || !Number.isSafeInteger(Number(nonce)) || !gas || !price || tip === undefined) throw new Error();
      const raw = await account.signTransaction({
        type: "eip1559", chainId, to, data, nonce: Number(nonce), gas, maxFeePerGas: price * 2n + tip, maxPriorityFeePerGas: tip,
      });
      return hexToBytes(raw);
    },
    async broadcast(transaction) {
      const hash = await call("eth_sendRawTransaction", [bytesToHex(transaction)]);
      if (hash !== keccak256(transaction)) throw new Error();
      return hash;
    },
  };
}

function solana(env: Env, cluster: string, programId: string): Publisher {
  const call = rpc(env[`PUBLISHER_SOLANA_RPC_${cluster}`] ?? env[`PUBLISHER_SOLANA_RPC_${cluster.replaceAll("-", "_").toUpperCase()}`]);
  // Solana CLI keypair JSON contains the 32-byte Ed25519 seed followed by the public key.
  const bytes = parseStrictJson(env.PUBLISHER_SOLANA_KEY ?? "");
  if (!Array.isArray(bytes) || bytes.length !== 64 || !bytes.every(n => Number.isInteger(n) && n >= 0 && n < 256)) throw new Error();
  const payer = base58.encode(Uint8Array.from(bytes.slice(32)));
  return {
    target: { kind: "solana", cluster, programId, payer },
    async read(pin, deploymentId, keyHash) {
      if (pin.kind !== "solana") throw new Error();
      const address = sessionAddress(programId, deploymentId, keyHash);
      const result = await call("getAccountInfo", [address, { encoding: "base64", commitment: pin.commitment ?? "confirmed" }]);
      if (!record(result)) throw new Error();
      const info = result.value;
      if (info === null) return;
      if (!record(info) || info.executable !== false || info.owner !== programId ||
          !Array.isArray(info.data) || info.data.length !== 2 || info.data[1] !== "base64" || typeof info.data[0] !== "string") {
        throw new Error("REGISTRY_CONFLICT");
      }
      const times = Uint8Array.from(atob(info.data[0]), c => c.charCodeAt(0));
      if (times.length !== 16) throw new Error("REGISTRY_CONFLICT");
      const view = new DataView(times.buffer);
      return { issuedAtMs: Number(view.getBigUint64(0)), expiresAtMs: Number(view.getBigUint64(8)) };
    },
    async sign(tx) {
      if (tx.kind !== "solana" || tx.data.length !== 625) throw new Error();
      const block = await call("getLatestBlockhash", [{ commitment: "confirmed" }]);
      if (!record(block) || !record(block.value) || typeof block.value.blockhash !== "string" || block.value.blockhash.length > 44) throw new Error();
      const recent = base58.decode(block.value.blockhash);
      const addresses = [...tx.accounts.map(a => a.address), programId];
      if (recent.length !== 32 || new Set(addresses).size !== 4) throw new Error();
      // Legacy message, one signer, two read-only accounts. Shortvec(625) = f1 04.
      const message = new Uint8Array([
        1, 0, 2, 4, ...addresses.flatMap(a => [...base58.decode(a)]), ...recent,
        1, 3, 3, 0, 1, 2, 0xf1, 4, ...tx.data,
      ]);
      const pkcs8 = new Uint8Array([...hexToBytes("0x302e020100300506032b657004220420"), ...bytes.slice(0, 32)]);
      const key = await crypto.subtle.importKey("pkcs8", pkcs8, "Ed25519", false, ["sign"]);
      const signature = await crypto.subtle.sign("Ed25519", key, message);
      const publicKey = await crypto.subtle.importKey("raw", Uint8Array.from(bytes.slice(32)), "Ed25519", false, ["verify"]);
      if (!await crypto.subtle.verify("Ed25519", publicKey, signature, message)) throw new Error();
      return new Uint8Array([1, ...new Uint8Array(signature), ...message]);
    },
    async broadcast(transaction) {
      const signature = await call("sendTransaction", [btoa(String.fromCharCode(...transaction)), {
        encoding: "base64", preflightCommitment: "confirmed",
      }]);
      if (signature !== base58.encode(transaction.subarray(1, 65))) throw new Error();
      return signature;
    },
  };
}

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);
    if (url.pathname !== "/register" || url.search) return new Response(null, { status: 404 });
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
    const invalid = () => new Response(null, { status: 400 });
    try {
      const body = await readJson(request, 16_384);
      if (!record(body) || Object.keys(body).length !== 4) return invalid();
      const { target } = body;
      const id = hash(body.id);
      if (typeof target !== "string" || !env.PUBLISHER_TARGETS?.split(",").some(t => t.trim() === target)) return invalid();
      const trust = resolveTrust(env);
      if (trust.manifestDigest !== body.manifestDigest) return invalid();
      const session = parseSession(body.session);
      const { keyHash, deploymentId, issuedAtMs, expiresAtMs } = session;
      const [kind, network, address, ...extra] = target.split(":");
      if (!network || !address || extra.length) return invalid();
      const publisher = kind === "evm" && /^[1-9]\d*$/.test(network) && isAddress(address)
        ? evm(env, Number(network), address)
        : kind === "solana" && /^[a-z0-9][a-z0-9-]*$/.test(network) ? solana(env, network, address) : null;
      if (!publisher) return invalid();
      // The SDK checks the signed target, lifetime and local proof before it calls read().
      const result = await submitRegistration(trust, session, publisher);
      const receipt = result.status === "registered"
        ? { status: "confirmed", transaction: "existing" }
        : { status: "pending", transaction: result.transaction };
      return Response.json({ id, target, keyHash, deploymentId, issuedAtMs, expiresAtMs, ...receipt });
    } catch (error) {
      if (error instanceof Error && error.message === "REGISTRY_CONFLICT") return new Response(null, { status: 409 });
      return invalid();
    }
  },
};
