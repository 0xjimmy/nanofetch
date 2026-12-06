import { Credential } from "mppx";
import { Header } from "mppx/x402";
import { getAddress, isAddress, isHex, recoverTypedDataAddress } from "viem";

import { canonicalJson, sha256Hex } from "../protocol/index.ts";
import type { ServiceStore } from "../store/index.ts";
import type { ApiKeyRecord, ObserveFailure, PaymentNetworkSpec } from "../types.ts";
import { PAYMENT_NETWORK_PRESETS } from "./networks.ts";

export interface Eip3009Authorization {
  from: `0x${string}`;
  to: `0x${string}`;
  value: string;
  validAfter: string;
  validBefore: string;
  nonce: `0x${string}`;
}

export type ObserveAuth =
  | { mode: "api-key"; key: ApiKeyRecord }
  | { mode: "mpp" | "x402"; purchaseId: string; authorization?: Eip3009Authorization; signature?: `0x${string}` }
  | { mode: "unauthenticated" };

export type AuthResult =
  | { ok: true; auth: ObserveAuth }
  | { ok: false; status: 401 | 429; error: ObserveFailure };

const TRANSFER_WITH_AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

const UINT_STRING = /^\d+$/;

function extractEip3009Fields(raw: unknown): Eip3009Authorization | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const { from, to, value, validAfter, validBefore, nonce } = record;
  if (
    typeof from !== "string" || !isAddress(from, { strict: false }) ||
    typeof to !== "string" || !isAddress(to, { strict: false }) ||
    typeof nonce !== "string" || !isHex(nonce, { strict: true }) || nonce.length !== 66
  ) {
    return null;
  }
  const valueStr = typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? String(value)
    : typeof value === "string" && UINT_STRING.test(value) ? value : null;
  const validAfterStr = typeof validAfter === "number" && Number.isSafeInteger(validAfter) && validAfter >= 0 ? String(validAfter)
    : typeof validAfter === "string" && UINT_STRING.test(validAfter) ? validAfter : null;
  const validBeforeStr = typeof validBefore === "number" && Number.isSafeInteger(validBefore) && validBefore >= 0 ? String(validBefore)
    : typeof validBefore === "string" && UINT_STRING.test(validBefore) ? validBefore : null;
  if (valueStr === null || validAfterStr === null || validBeforeStr === null) return null;
  return {
    from: from.toLowerCase() as `0x${string}`,
    to: to.toLowerCase() as `0x${string}`,
    value: valueStr,
    validAfter: validAfterStr,
    validBefore: validBeforeStr,
    nonce: nonce.toLowerCase() as `0x${string}`,
  };
}

function extractSignature(raw: unknown): `0x${string}` | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const sig = (raw as Record<string, unknown>)["signature"];
  return typeof sig === "string" && isHex(sig, { strict: true }) && sig.length >= 130 ? sig : undefined;
}

export async function verifyEip3009CredentialSignature(
  auth: Eip3009Authorization,
  signature: `0x${string}`,
  network: PaymentNetworkSpec = PAYMENT_NETWORK_PRESETS["base-sepolia-usdc"],
): Promise<boolean> {
  try {
    const signer = await recoverTypedDataAddress({
      domain: {
        chainId: network.chainId,
        name: network.eip712Name,
        version: network.eip712Version,
        verifyingContract: network.address,
      },
      types: TRANSFER_WITH_AUTHORIZATION_TYPES,
      primaryType: "TransferWithAuthorization",
      message: {
        from: getAddress(auth.from),
        to: getAddress(auth.to),
        value: BigInt(auth.value),
        validAfter: BigInt(auth.validAfter),
        validBefore: BigInt(auth.validBefore),
        nonce: auth.nonce,
      },
      signature,
    });
    return signer.toLowerCase() === auth.from.toLowerCase();
  } catch {
    return false;
  }
}

async function parsePaidCredential(
  protocol: "mpp" | "x402",
  headerValue: string,
): Promise<{ purchaseId: string; authorization?: Eip3009Authorization; signature?: `0x${string}` }> {
  let authorization: Eip3009Authorization | null = null;
  let signature: `0x${string}` | undefined;
  try {
    if (protocol === "x402") {
      const parsed = Header.decodePaymentSignature(headerValue);
      const inner = parsed.payload;
      if (inner && typeof inner === "object" && "authorization" in inner) {
        authorization = extractEip3009Fields(inner.authorization);
        signature = extractSignature(inner);
      }
    } else {
      const parsed = Credential.deserialize(headerValue);
      authorization = extractEip3009Fields(parsed.payload);
      signature = extractSignature(parsed.payload);
    }
  } catch {
    authorization = null;
    signature = undefined;
  }
  const preimage = authorization
    ? `auth:${canonicalJson({ ...authorization })}`
    : `raw:${headerValue.trim()}`;
  const purchaseId = "pur_" + await sha256Hex("nanofetch:purchase:v1", preimage);
  return {
    purchaseId,
    ...(authorization ? { authorization } : {}),
    ...(signature ? { signature } : {}),
  };
}

export async function checkAuth(request: Request, store: ServiceStore, allowExhausted = false): Promise<AuthResult> {
  const authorization = request.headers.get("Authorization");
  const bearer = /^Bearer\s+(.+)$/i.exec(authorization ?? "")?.[1];
  const apiKey = request.headers.get("x-api-key") ?? bearer;
  if (apiKey !== undefined && apiKey !== null) {
    const key = await store.getApiKeyByHash(await sha256Hex(apiKey));
    if (!key || key.disabled) {
      return {
        ok: false,
        status: 401,
        error: { stage: "auth", code: "invalid_api_key", message: "The API key is invalid or disabled." },
      };
    }
    if (!allowExhausted && key.quotaUsed >= key.quotaLimit) {
      return {
        ok: false,
        status: 429,
        error: { stage: "auth", code: "quota_exceeded", message: "The API key has no remaining quota." },
      };
    }
    return { ok: true, auth: { mode: "api-key", key } };
  }

  const x402 = request.headers.get("PAYMENT-SIGNATURE");
  if (x402 !== null) {
    return { ok: true, auth: { mode: "x402", ...(await parsePaidCredential("x402", x402)) } };
  }
  if (authorization && /^Payment(?:\s|$)/i.test(authorization)) {
    return {
      ok: true,
      auth: { mode: "mpp", ...(await parsePaidCredential("mpp", authorization)) },
    };
  }
  return { ok: true, auth: { mode: "unauthenticated" } };
}
