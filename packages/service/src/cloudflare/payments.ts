import { canonicalJson, parseStrictJson, type PaymentPrice } from "@nanofetch/sdk";
import { Challenge, Credential, Receipt } from "mppx";
import { AuthorizationPayloadSchema, authorizationTypes, challengeHash } from "mppx/evm";
import { evm, Mppx } from "mppx/server";
import { Header, Types } from "mppx/x402";
import {
  createPublicClient, formatUnits, getAddress, http, isAddress, isHex, keccak256, pad,
  recoverTypedDataAddress, sha256, toBytes, zeroAddress, type Hash,
} from "viem";
import type { GatewayPaymentConfig, StellarX402Rail } from "./config.ts";

type Method = "x402" | "mpp";
type Authorization = Types.ExactEip3009Payload["authorization"];
type Settlement =
  | { outcome: "success"; receipt: string }
  | { outcome: "rejected" | "unknown" };

export interface Payment {
  method: Method;
  buyer: string;
  paymentId: Hash;
  authorization: Authorization | null;
  expiresAt: number;
  settle(): Promise<Settlement>;
}

const word = /^0x[0-9a-f]{64}$/i;
const usedTopic = keccak256(toBytes("AuthorizationUsed(address,bytes32)"));
const transferTopic = keccak256(toBytes("Transfer(address,address,uint256)"));

function requirements(config: GatewayPaymentConfig, price: PaymentPrice): Types.PaymentRequirements {
  return {
    scheme: "exact", network: config.network, asset: getAddress(config.tokenAddress),
    payTo: getAddress(config.recipient), amount: price.amount, maxTimeoutSeconds: price.expiresInSeconds,
    extra: { assetTransferMethod: "eip3009", name: config.eip712Name, version: config.eip712Version },
  };
}

// A failed request or an invalid response cannot rule out a completed transfer.
class Rejected extends Error {}

async function transfer(config: GatewayPaymentConfig, accepted: Types.PaymentRequirements,
  payload: Types.ExactEip3009Payload) {
  const paymentPayload = { x402Version: 2, accepted, payload };
  const response = await fetch(config.facilitatorUrl.replace(/\/+$/, "") + "/settle", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements: accepted }),
  });
  if (response.status >= 500) throw new Error("Settlement unavailable.");
  const result = Types.SettleResponseSchema.parse(await response.json());
  if (result.network !== config.network) throw new Error("Unexpected settlement network.");
  if (!result.success) throw new Rejected();
  if (!response.ok || !word.test(result.transaction) ||
      (result.payer !== undefined && result.payer.toLowerCase() !== payload.authorization.from.toLowerCase()) ||
      (result.amount !== undefined && result.amount !== accepted.amount)) {
    throw new Error("Invalid settlement receipt.");
  }
  return result;
}

function stellarOffer(rail: StellarX402Rail, price: PaymentPrice) {
  const accepted = {
    scheme: "exact", network: rail.network, asset: rail.asset, payTo: rail.recipient,
    amount: rail.amount ?? String(BigInt(price.amount) * 10n), maxTimeoutSeconds: price.expiresInSeconds,
    extra: { areFeesSponsored: rail.areFeesSponsored ?? false },
  };
  return { rail, accepted };
}

async function stellarPayment({ rail, accepted }: ReturnType<typeof stellarOffer>, transaction: string,
  url: string, token?: string): Promise<Payment | undefined> {
  if (!transaction || (rail.bearerTokenEnv && !token?.trim())) return;
  const { network } = rail;
  const paymentPayload = { x402Version: 2, accepted, resource: { url }, payload: { transaction } };
  const body = JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements: accepted });
  async function submit(action: "verify" | "settle") {
    const response = await fetch(rail.facilitatorUrl.replace(/\/+$/, "") + "/" + action, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000), body,
      headers: { "Content-Type": "application/json", ...(token && { Authorization: "Bearer " + token }) },
    });
    if (!response.ok) throw new Error("Stellar facilitator unavailable.");
    return response.json();
  }
  const expiresAt = Date.now() + accepted.maxTimeoutSeconds * 1000;
  const verified: unknown = await submit("verify");
  if (!verified || typeof verified !== "object" || ("network" in verified && verified.network !== network) ||
      ("amount" in verified && verified.amount !== accepted.amount)) return;
  const verification = Types.VerifyResponseSchema.parse(verified);
  if (!verification.isValid) return;
  return {
    method: "x402", buyer: "x402:" + network + ":" + sha256(toBytes(transaction)).slice(0, 18),
    paymentId: sha256(toBytes(canonicalJson({ network, transaction }))), authorization: null, expiresAt,
    async settle() {
      try {
        const result = Types.SettleResponseSchema.parse(await submit("settle"));
        if (result.network !== network) return { outcome: "unknown" };
        if (!result.success) return { outcome: "rejected" };
        if (!/^[a-f0-9]{64}$/i.test(result.transaction) ||
            (result.amount !== undefined && result.amount !== accepted.amount) ||
            (result.payer !== undefined && verification.payer !== undefined && result.payer !== verification.payer)) {
          return { outcome: "unknown" };
        }
        return { outcome: "success", receipt: Header.encodePaymentResponse(result) };
      } catch {
        return { outcome: "unknown" };
      }
    },
  };
}

function mppServer(config: GatewayPaymentConfig, secretKey: string, accepted: Types.PaymentRequirements) {
  return Mppx.create({
    realm: config.realm, secretKey,
    methods: [evm.charge({
      currency: config.tokenAddress, chainId: config.chainId, decimals: config.decimals,
      authorization: { name: config.eip712Name, version: config.eip712Version },
      recipient: getAddress(config.recipient),
      async settle({ payload: { type, signature, ...authorization } }) {
        const result = await transfer(config, accepted, { signature, authorization });
        return { reference: result.transaction };
      },
    })],
  });
}

export function paymentOffer(config: GatewayPaymentConfig, method: Method, price: PaymentPrice,
  url: string, terms: string, secretKey?: string, tokenFor?: (name: string) => string | undefined) {
  if (!isAddress(config.recipient, { strict: false }) || config.recipient === zeroAddress ||
      !isAddress(config.tokenAddress, { strict: false }) || config.tokenAddress === zeroAddress || !URL.canParse(config.facilitatorUrl) ||
      config.network !== `eip155:${config.chainId}` || price.network !== config.network || price.asset !== config.asset ||
      (price.recipient && price.recipient.toLowerCase() !== config.recipient.toLowerCase())) return;

  const accepted = requirements(config, price);
  const stellar = method === "x402" ? (config.extraRails ?? []).map(rail => stellarOffer(rail, price)) : [];
  let mpp: ReturnType<typeof mppServer> | undefined;
  if (method === "mpp") {
    if (!secretKey?.trim()) return;
    try {
      mpp = mppServer(config, secretKey, accepted);
    } catch {
      // An invalid realm or a short MPP key must not disable x402.
      return;
    }
  }
  const request = {
    amount: formatUnits(BigInt(price.amount), config.decimals),
    externalId: sha256(toBytes(JSON.stringify([new URL(url).origin, terms]))),
  };

  async function challenge(): Promise<[string, string]> {
    // mppx validates challenges and signatures against an EVM-only schema.
    if (stellar.length) {
      const accepts = [accepted, ...stellar.map(offer => offer.accepted)];
      const bytes = new TextEncoder().encode(JSON.stringify({ x402Version: 2, resource: { url }, accepts }));
      return ["Payment-Required", btoa(String.fromCharCode(...bytes))];
    }
    if (!mpp) return ["Payment-Required", Header.encodePaymentRequired({
      x402Version: 2, resource: { url }, accepts: [accepted],
    })];
    const expires = new Date(Date.now() + price.expiresInSeconds * 1000).toISOString();
    return ["WWW-Authenticate", Challenge.serialize(await mpp.challenge.evm.charge({ ...request, expires }))];
  }

  async function authenticate(header: string): Promise<Payment | { mismatch: Hash } | undefined> {
    let signed: Types.ExactEip3009Payload;
    let matches: boolean;
    let expiresAt = Infinity;
    if (mpp) {
      const credential = Credential.deserialize(header);
      const { challenge } = credential;
      const { type, signature, ...authorization } = AuthorizationPayloadSchema.parse(credential.payload);
      if (!secretKey || !Challenge.verify(challenge, { secretKey }) || challenge.method !== "evm" ||
          challenge.intent !== "charge" || challenge.realm !== config.realm || !challenge.expires ||
          authorization.nonce !== challengeHash(challenge)) return;
      matches = challenge.request.externalId === request.externalId;
      expiresAt = Date.parse(challenge.expires);
      if (!Number.isFinite(expiresAt)) return;
      signed = { authorization, signature };
    } else {
      if (stellar.length) {
        const raw = parseStrictJson(Uint8Array.from(atob(header.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0)));
        if (raw && typeof raw === "object" && "payload" in raw && raw.payload &&
            typeof raw.payload === "object" && "transaction" in raw.payload) {
          if (typeof raw.payload.transaction !== "string" || !("x402Version" in raw) || raw.x402Version !== 2 ||
              !("resource" in raw) || Types.ResourceInfoSchema.parse(raw.resource).url !== url || !("accepted" in raw)) return;
          const offer = stellar.find(item => canonicalJson(item.accepted) === canonicalJson(raw.accepted));
          if (!offer) return;
          const name = offer.rail.bearerTokenEnv;
          return stellarPayment(offer, raw.payload.transaction, url, name ? tokenFor?.(name) : undefined);
        }
      }
      const payment = Header.decodePaymentSignature(header);
      if (!("authorization" in payment.payload)) return;
      matches = payment.resource?.url === url && canonicalJson(payment.accepted) === canonicalJson(accepted);
      signed = payment.payload;
    }
    const { authorization: auth, signature } = signed;
    if (auth.value.length > 78 || auth.validAfter.length > 78 || auth.validBefore.length > 78 || !isHex(auth.nonce) ||
        !isHex(signature) || signature.length !== 132) return;
    matches &&= auth.to.toLowerCase() === accepted.payTo.toLowerCase() && auth.value === accepted.amount;
    const validAfter = BigInt(auth.validAfter);
    const validBefore = BigInt(auth.validBefore);
    if (validAfter > BigInt(Math.floor(Date.now() / 1000)) || validAfter >= validBefore) return;
    expiresAt = Math.min(expiresAt, Number(validBefore) * 1000);
    // mppx rejects expired challenges. Verify their signatures separately for D1 replay only.
    const signer = mpp && matches && expiresAt > Date.now()
      ? (await mpp.validateCredential(header, { request })).payer
      : await recoverTypedDataAddress({
          domain: {
            chainId: config.chainId, name: config.eip712Name, version: config.eip712Version,
            verifyingContract: config.tokenAddress,
          },
          types: authorizationTypes, primaryType: "TransferWithAuthorization", signature,
          message: {
            from: getAddress(auth.from), to: getAddress(auth.to), nonce: auth.nonce,
            value: BigInt(auth.value), validAfter, validBefore,
          },
        });
    if (signer?.toLowerCase() !== auth.from.toLowerCase()) return;
    const authorization = {
      from: signer.toLowerCase(), to: auth.to.toLowerCase(), nonce: auth.nonce.toLowerCase(),
      value: auth.value, validAfter: String(validAfter), validBefore: String(validBefore),
    };
    const paymentId = sha256(toBytes(canonicalJson(authorization)));
    if (!matches) return { mismatch: paymentId };
    return {
      method, buyer: method + ":" + authorization.from, paymentId, authorization, expiresAt,
      async settle() {
        try {
          const receipt = mpp
            ? Receipt.serialize(await mpp.broadcastCredential(header, { request }))
            : Header.encodePaymentResponse(await transfer(config, accepted, signed));
          return { outcome: "success", receipt };
        } catch (error) {
          return { outcome: error instanceof Rejected ? "rejected" : "unknown" };
        }
      },
    };
  }
  return { challenge, authenticate };
}

// Only a successful transaction with both token events can resolve an interrupted settlement.
export async function checkSettled(config: GatewayPaymentConfig, method: Method, auth: Authorization) {
  if (!config.rpcUrl || auth.to !== config.recipient.toLowerCase() || !isAddress(auth.from) ||
      !isHex(auth.nonce) || !word.test(auth.nonce)) return;
  const client = createPublicClient({ transport: http(config.rpcUrl, { retryCount: 0, timeout: 5000 }) });
  const from = pad(auth.from, { size: 32 });
  const to = pad(getAddress(auth.to), { size: 32 }).toLowerCase();
  const token = config.tokenAddress.toLowerCase();
  if (await client.getChainId() !== config.chainId) return;
  const latest = await client.getBlockNumber();
  const logs = await client.request({ method: "eth_getLogs", params: [{
    address: config.tokenAddress, topics: [usedTopic, from, auth.nonce],
    fromBlock: `0x${(latest > 9000n ? latest - 9000n : 0n).toString(16)}`, toBlock: "latest",
  }] });
  for (const log of logs) {
    const transaction = log.transactionHash;
    if (log.removed || !transaction || !word.test(transaction)) continue;
    const receipt = await client.request({ method: "eth_getTransactionReceipt", params: [transaction] });
    if (receipt?.status !== "0x1" || receipt.transactionHash !== transaction) continue;
    const events = receipt.logs.filter(event => !event.removed && event.address.toLowerCase() === token);
    const used = events.some(event => event.topics[0] === usedTopic &&
      event.topics[1]?.toLowerCase() === from && event.topics[2]?.toLowerCase() === auth.nonce);
    const paid = events.some(event => event.topics[0] === transferTopic &&
      event.topics[1]?.toLowerCase() === from && event.topics[2]?.toLowerCase() === to &&
      word.test(event.data) && BigInt(event.data) === BigInt(auth.value));
    if (used && paid) return method === "x402"
      ? Header.encodePaymentResponse({ success: true, transaction, network: config.network, payer: getAddress(auth.from) })
      : Receipt.serialize({ method: "evm", status: "success", timestamp: new Date().toISOString(), reference: transaction });
  }
}
