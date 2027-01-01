import { BLS, GNARK, HYBRID, ML_DSA } from "./suites.ts";
import { computeKeyHash, siblingLeafHashes } from "./crypto.ts";
import { ed25519 } from "@noble/curves/ed25519.js";
import { base58 } from "@scure/base";
import { decodePayload } from "./verify.ts";
import { keccak256, bytesToHex, concatHex, encodeFunctionData, hexToBytes, isHash, numberToHex, sha256, stringToHex } from "viem";
import type { Hash, Hex, ObservationResult, SessionRecord } from "./index.ts";
import {
  allowed, assertTrust, registrationProof as proofFor, sessionKeys, registryPin, u64, type RegistryPin, type RegistryTarget, type VerifierTrust,
} from "./sessions.ts";

export { base58 as solanaBase58 };

export const registryAbi = [
  { type: "function", name: "register", stateMutability: "nonpayable", outputs: [], inputs: [
    { type: "bytes32", name: "proofSchemeId" }, { type: "bytes32", name: "keyHash" }, { type: "uint64", name: "issuedAtMs" },
    { type: "uint64", name: "expiresAtMs" }, { type: "bytes", name: "proof" },
  ] },
  { type: "function", name: "sessions", stateMutability: "view", inputs: [{ type: "bytes32", name: "keyHash" }],
    outputs: [{ type: "uint64", name: "issuedAtMs" }, { type: "uint64", name: "expiresAtMs" }] },
] as const;

export function sessionAddress(programId: string, deploymentId: Hash, keyHash: Hash): string {
  if (!isHash(deploymentId) || !isHash(keyHash)) throw new Error("Invalid PDA input.");
  return pda(programId, concatHex([stringToHex("session"), deploymentId, keyHash]));
}

function pda(programId: string, prefix: Hex): string {
  if (programId.length > 44) throw new Error("Invalid program ID.");
  const program = base58.decode(programId);
  if (program.length !== 32) throw new Error("Invalid program ID.");
  const suffix = concatHex([bytesToHex(program), stringToHex("ProgramDerivedAddress")]);
  for (let bump = 255; bump >= 0; bump--) {
    const hash = sha256(concatHex([prefix, numberToHex(bump, { size: 1 }), suffix]), "bytes");
    // Solana excludes every decompressible Edwards point, including small-order points.
    try { ed25519.Point.fromBytes(hash, true); }
    catch { return base58.encode(hash); }
  }
  throw new Error("No session PDA.");
}

function account(address: string, writable = false, signer = false) {
  if (address.length > 44 || base58.decode(address).length !== 32) throw new Error("Invalid account.");
  return { address, writable, signer };
}

function accounts(payer: string, target: string) {
  return [account(payer, true, true), account(target, true), account("11111111111111111111111111111111")];
}

export type Registration =
  | { kind: "evm"; chainId: number; to: Hex; data: Hex }
  | { kind: "solana"; cluster: string; programId: string; accounts: ReturnType<typeof accounts>; data: Uint8Array };

export interface Publisher {
  target: Extract<RegistryTarget, { kind: "evm" }> | (Extract<RegistryTarget, { kind: "solana" }> & { payer: string });
  /** Read a confirmed entry at the pinned registry. Throw on RPC errors. */
  read(pin: RegistryPin, deploymentId: Hash, keyHash: Hash): Promise<Pick<SessionRecord, "issuedAtMs" | "expiresAtMs"> | undefined>;
  sign(request: Registration): Promise<Uint8Array>;
  broadcast(transaction: Uint8Array): Promise<string>;
}

/** The caller signs and broadcasts. A transaction ID does not prove confirmation. */
export async function submitRegistration(trust: VerifierTrust, input: SessionRecord, publisher: Publisher, nowMs = Date.now()) {
  assertTrust(trust);
  const session = { ...input };
  const { keyHash, deploymentId, issuedAtMs, expiresAtMs } = session;
  if (trust.proofScheme !== GNARK) throw new Error("INVALID_PROOF_SCHEME");
  const registrationProof = proofFor(session, trust.proofScheme);
  const payer = publisher.target.kind === "solana" ? publisher.target.payer : undefined;
  const pin = Object.freeze(registryPin(trust.manifest, publisher.target));
  if (!Number.isSafeInteger(nowMs) || nowMs < issuedAtMs || nowMs >= expiresAtMs ||
      !allowed(trust.manifest, keyHash, nowMs) || !trust.verifyRegistration(session)) throw new Error("INVALID_SESSION");
  const existing = await publisher.read(pin, deploymentId, keyHash);
  if (existing) {
    if (existing.issuedAtMs !== issuedAtMs || existing.expiresAtMs !== expiresAtMs) throw new Error("REGISTRY_CONFLICT");
    return { status: "registered" } as const;
  }
  if (!registrationProof || !trust.verifyLocalProof(session)) throw new Error("INVALID_REGISTRATION_PROOF");
  const request: Registration = pin.kind === "evm"
    ? { kind: "evm", chainId: pin.chainId, to: pin.registryAddress, data: encodeFunctionData({
      abi: registryAbi, functionName: "register", args: [keccak256(stringToHex(trust.proofScheme)), keyHash, BigInt(issuedAtMs), BigInt(expiresAtMs), registrationProof],
    }) }
    : { kind: "solana", cluster: pin.cluster, programId: pin.programId,
      accounts: accounts(payer ?? "", sessionAddress(pin.programId, deploymentId, keyHash)),
      data: hexToBytes(concatHex(["0x00", keyHash, u64(issuedAtMs), u64(expiresAtMs), registrationProof])) };
  const signed = await publisher.sign(request);
  checkTransaction(pin.kind, signed);
  return { status: "submitted", transaction: await publisher.broadcast(signed) } as const;
}

/** Serialize the common 176-byte receipt. The consumer still verifies the signature. */
export function encodeReceipt({ keyHash, startedAtMs, observedAtMs, signature, signatures }: ObservationResult): Hex {
  if (signatures && signature && signatures[BLS] !== signature) throw new Error("Invalid receipt.");
  signature ??= signatures?.[BLS];
  if (!isHash(keyHash) || !Number.isSafeInteger(startedAtMs) || !Number.isSafeInteger(observedAtMs) ||
      !signature || startedAtMs < 1 || observedAtMs < startedAtMs || !/^0x[0-9a-f]{256}$/.test(signature)) throw new Error("Invalid receipt.");
  return concatHex([keyHash, u64(startedAtMs), u64(observedAtMs), signature]);
}

/** Check the serialized packet after adding all signatures, accounts and budget instructions. */
export function checkTransaction(chain: Registration["kind"], signed: Uint8Array) {
  if (!(signed instanceof Uint8Array) || !signed.byteLength ||
      (chain === "solana" && signed.byteLength > 1232) || (chain !== "solana" && chain !== "evm")) {
    throw new Error("Invalid transaction size or chain.");
  }
}

function pricePacket(result: ObservationResult, signer: Hex | SessionRecord): Hex {
  const keys = typeof signer === "string" ? { [BLS]: signer } : sessionKeys(signer);
  const publicKey = keys[BLS];
  const dual = !!keys[ML_DSA];
  const suites = dual ? HYBRID : [BLS] as const;
  if (!publicKey || computeKeyHash(dual ? "keyset-v1" : "single-keccak256", suites, keys) !== result.keyHash ||
      typeof signer !== "string" && signer.keyHash !== result.keyHash) throw new Error("INVALID_KEY");
  decodePayload(result.payload);
  return concatHex([encodeReceipt(result), publicKey, ...siblingLeafHashes(suites, keys, BLS)]);
}

export function encodePriceUpdate(result: ObservationResult, signer: Hex | SessionRecord): Hex {
  const data = concatHex([pricePacket(result, signer), result.payload]);
  return encodeFunctionData({
    abi: [{ type: "function", name: "update", stateMutability: "nonpayable", inputs: [{ type: "bytes" }], outputs: [] }],
    functionName: "update", args: [data],
  });
}

export type PriceSource = { kind: "inline" | "values" | "verify" } | { kind: "account"; address: string; offset: number };

/** The calling program supplies exactly the same ABI bytes in each mode. */
export function solanaPriceInstruction(
  programId: string, payer: string, feedId: Hash, session: SessionRecord, result: ObservationResult, source: PriceSource,
) {
  if (!isHash(feedId) || session.keyHash !== result.keyHash) throw new Error("Invalid price stream.");
  const packet = pricePacket(result, session);
  const registered = account(sessionAddress(programId, session.deploymentId, result.keyHash));
  if (source.kind === "verify") {
    return { programId, accounts: [registered], data: hexToBytes(concatHex(["0x04", packet, result.payload])) };
  }
  const keys = accounts(payer, pda(programId, concatHex([stringToHex("price"), feedId])));
  keys.push(registered);
  let data: Hex;
  switch (source.kind) {
    case "inline":
      data = concatHex(["0x01", packet, result.payload]);
      break;
    case "account":
      if (!Number.isSafeInteger(source.offset) || source.offset < 0 || source.offset > 0xffff_ffff - 64) {
        throw new Error("Invalid payload offset.");
      }
      keys.push(account(source.address));
      data = concatHex(["0x02", packet, numberToHex(source.offset, { size: 4 }), "0x00000040"]);
      break;
    case "values": {
      const { price, tradeTimeMs } = decodePayload(result.payload);
      data = concatHex(["0x03", packet, numberToHex(price, { size: 16 }), u64(tradeTimeMs)]);
      break;
    }
    default: throw new Error("Unknown payload source.");
  }
  return { programId, accounts: keys, data: hexToBytes(data) };
}
