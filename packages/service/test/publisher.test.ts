import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "bun:test";
import { GNARK, registryAbi, sessionAddress, solanaBase58 as base58 } from "@nanofetch/sdk";
import {
  decodeFunctionData, encodeFunctionResult, hexToBytes, keccak256, stringToHex, parseTransaction, recoverTransactionAddress,
  type TransactionSerializedEIP1559,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { submitToRegistry } from "../src/cloudflare/publication.ts";
import publisher from "../src/cloudflare/publisher.ts";
import { badProof, body, pins, session } from "./registration.ts";

const { deploymentId, keyHash, issuedAtMs, expiresAtMs } = session;
const { manifestDigest } = pins;
const { registryAddress } = body.consumers.evm[0]!;
const { programId } = body.consumers.solana[0]!;
const evm = "evm:1:" + registryAddress;
const solana = "solana:devnet:" + programId;
const parts = btoa(JSON.stringify({ body, pins })).match(/.{1,4096}/g)!;
const key = generatePrivateKey();
const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
const seed = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).slice(-32);
const payer = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
const env = {
  NANOFETCH_VERIFIER_PARTS: String(parts.length),
  ...Object.fromEntries(parts.map((part, i) => ["NANOFETCH_VERIFIER_PART_" + i, part])),
  PUBLISHER_TARGETS: evm + "," + solana,
  PUBLISHER_EVM_KEY: key, PUBLISHER_EVM_RPC_1: "https://evm.invalid",
  PUBLISHER_SOLANA_KEY: JSON.stringify([...seed, ...payer]), PUBLISHER_SOLANA_RPC_devnet: "https://solana.invalid",
};

const original = { fetch, now: Date.now };
let calls: string[];
let rpc: (method: string, params: unknown[]) => unknown;
beforeEach(() => {
  calls = [];
  rpc = () => { throw new Error("Unexpected RPC"); };
  Date.now = () => issuedAtMs + 1000;
  globalThis.fetch = (async (_, init) => {
    const { id, method, params } = JSON.parse(String(init?.body));
    calls.push(method);
    return Response.json({ jsonrpc: "2.0", id, result: rpc(method, params) });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = original.fetch;
  Date.now = original.now;
});

const url = "https://publisher/register";
const binding = { fetch: (url: string, init: RequestInit) => publisher.fetch(new Request(url, init), env) };
const submit = (target: string) => submitToRegistry(binding, "scope", manifestDigest, session, target);
const send = (changes = {}) => binding.fetch(url, { method: "POST",
  body: JSON.stringify({ id: keyHash, target: evm, manifestDigest, session, ...changes }) });

test("publisher rejects bad routes, input, targets, proof and time bounds before RPC", async () => {
  assert.equal((await binding.fetch(url, {})).status, 405);
  assert.equal((await binding.fetch(url + "/extra", { method: "POST" })).status, 404);
  for (const body of ["{", " ".repeat(4097), '{"id":0,"id":1}']) {
    assert.equal((await binding.fetch(url, { method: "POST", body })).status, 400);
  }
  for (const change of [{ manifestDigest: keyHash }, { session: badProof }, { extra: true }, { target: "evm:2:" + registryAddress }]) {
    assert.equal((await send(change)).status, 400);
  }
  Date.now = () => expiresAtMs;
  assert.equal((await send()).status, 400);
  assert.deepEqual(calls, []);
});

function sessions(issued: number, expires: number) {
  return encodeFunctionResult({ abi: registryAbi, functionName: "sessions", result: [BigInt(issued), BigInt(expires)] });
}

test("EVM checks the pinned session and refuses conflicts without signing", async () => {
  let issued = issuedAtMs;
  rpc = (method, [tx]) => {
    if (method === "eth_chainId") return "0x1";
    assert.equal(method, "eth_call");
    assert.equal((tx as { to: string }).to, registryAddress);
    assert.deepEqual(decodeFunctionData({ abi: registryAbi, data: (tx as { data: `0x${string}` }).data }),
      { functionName: "sessions", args: [keyHash] });
    return sessions(issued, expiresAtMs);
  };
  assert.equal((await submit(evm)).status, "confirmed");
  issued++;
  assert.equal((await send()).status, 409);
  assert.deepEqual(calls, ["eth_chainId", "eth_call", "eth_chainId", "eth_call"]);
});

test("EVM broadcasts the signed EIP-1559 register call through the gateway contract", async () => {
  let raw: TransactionSerializedEIP1559 | undefined;
  rpc = (method, [tx]) => {
    if (method === "eth_sendRawTransaction") {
      raw = tx as TransactionSerializedEIP1559;
      return keccak256(raw);
    }
    return { eth_chainId: "0x1", eth_call: sessions(0, 0), eth_getTransactionCount: "0x2",
      eth_estimateGas: "0x100000", eth_gasPrice: "0x20", eth_maxPriorityFeePerGas: "0x1" }[method];
  };
  const result = await submit(evm);
  assert.ok(raw);
  assert.deepEqual(result, { status: "pending", transaction: keccak256(raw) });
  assert.equal(await recoverTransactionAddress({ serializedTransaction: raw }), privateKeyToAccount(key).address);
  const tx = parseTransaction(raw);
  assert.equal(tx.type, "eip1559");
  assert.equal(tx.to, registryAddress);
  assert.equal(tx.chainId, 1);
  assert.equal(tx.nonce, 2);
  assert.deepEqual(decodeFunctionData({ abi: registryAbi, data: tx.data! }), {
    functionName: "register", args: [keccak256(stringToHex(GNARK)), keyHash, BigInt(issuedAtMs), BigInt(expiresAtMs), session.registrationProof],
  });
});

const pda = sessionAddress(programId, deploymentId, keyHash);
const times = Buffer.alloc(16);
times.writeBigUInt64BE(BigInt(issuedAtMs));
times.writeBigUInt64BE(BigInt(expiresAtMs), 8);

test("Solana reads the session PDA and rejects conflicting times and owners", async () => {
  const info = { owner: programId, executable: false, data: [times.toString("base64"), "base64"] };
  rpc = (method, [address]) => {
    assert.equal(method, "getAccountInfo");
    assert.equal(address, pda);
    return { value: info };
  };
  assert.equal((await submit(solana)).status, "confirmed");
  info.owner = pda;
  assert.equal((await send({ target: solana })).status, 409);
  info.owner = programId;
  info.data[0] = Buffer.alloc(16).toString("base64");
  assert.equal((await send({ target: solana })).status, 409);
  assert.deepEqual(calls, Array(3).fill("getAccountInfo"));
});

test("Solana signs a legacy transaction with the exact 625-byte registration instruction", async () => {
  const recent = crypto.getRandomValues(new Uint8Array(32));
  let raw: Uint8Array<ArrayBuffer> | undefined;
  rpc = (method, [tx]) => {
    if (method === "getAccountInfo") return { value: null };
    if (method === "getLatestBlockhash") return { value: { blockhash: base58.encode(recent) } };
    assert.equal(method, "sendTransaction");
    raw = Uint8Array.from(Buffer.from(String(tx), "base64"));
    return base58.encode(raw.slice(1, 65));
  };
  const result = await submit(solana);
  assert.ok(raw);
  const signature = raw.slice(1, 65);
  const message = raw.slice(65);
  assert.deepEqual(result, { status: "pending", transaction: base58.encode(signature) });
  assert.ok(await crypto.subtle.verify("Ed25519", pair.publicKey, signature, message));
  assert.equal(raw[0], 1);
  assert.deepEqual([...message.slice(0, 172)], [1, 0, 2, 4, ...payer, ...base58.decode(pda), ...new Uint8Array(32),
    ...base58.decode(programId), ...recent, 1, 3, 3, 0, 1, 2, 0xf1, 4]);
  assert.equal(message.length - 172, 625);
  assert.deepEqual([...message.slice(172)], [0, ...hexToBytes(keyHash), ...times, ...hexToBytes(session.registrationProof!)]);
});

test("wrong networks, RPC errors and an outstanding nonce never trigger another send or expose credentials", async () => {
  for (const failure of ["network", "error", "pending"]) {
    calls = [];
    rpc = (method, params) => {
      if (failure === "error") throw new Error(env.PUBLISHER_EVM_RPC_1);
      if (method === "eth_chainId") return failure === "network" ? "0x2" : "0x1";
      if (method === "eth_call") return sessions(0, 0);
      return params[1] === "pending" ? "0x2" : "0x1";
    };
    const response = await send();
    assert.ok(!response.ok);
    assert.equal(await response.text(), "");
    assert.ok(!calls.includes("eth_sendRawTransaction"));
  }
});
