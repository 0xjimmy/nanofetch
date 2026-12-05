import { Receipt } from "mppx";
import { evm, Mppx } from "mppx/server";
import { Header, Types } from "mppx/x402";
import { getAddress, isAddress, keccak256, pad, parseUnits, toBytes } from "viem";

import type { PaymentReceiptSummary } from "../types.ts";

export type FacilitatorLike = Types.Facilitator;

export const DEFAULT_FACILITATOR_URL = "https://x402.org/facilitator";
export const PAYMENT_ASSET = evm.assets.baseSepolia.USDC;
export const PAYMENT_NETWORK = "eip155:84532";

export interface PaymentQuote {
  amount: string;
  requestHash: string;
}

export type PaymentPrecheck =
  | { ok: false; response: Response }
  | { ok: true; payer: string };

export type PaymentSettlement =
  | { ok: false; response: Response; outcome: "rejected" | "unknown" }
  | {
      ok: true;
      receipt: PaymentReceiptSummary;
      withReceipt(response: Response): Response;
    };

export interface OnChainSettlementCheck {
  from: `0x${string}`;
  to: `0x${string}`;
  value: string;
  nonce: `0x${string}`;
  amount: string;
}

export interface OnChainSettlementResult {
  transaction: `0x${string}`;
}

export interface PaymentGate {
  precheckMppx(request: Request, quote: PaymentQuote): Promise<PaymentPrecheck>;
  settleMppx(
    request: Request,
    quote: PaymentQuote,
    payment: { protocol: "mpp" | "x402"; purchaseId: string; payer: string },
  ): Promise<PaymentSettlement>;
  checkSettled?(params: OnChainSettlementCheck): Promise<OnChainSettlementResult | null>;
}

interface MppxOptions {
  recipient: `0x${string}`;
  secretKey: string;
  realm: string;
  facilitator?: FacilitatorLike;
  facilitatorUrl?: string;
  rpcUrl?: string;
  verifyOnChainSettlement?: (params: OnChainSettlementCheck) => Promise<OnChainSettlementResult | null>;
}

const AUTH_USED_TOPIC = keccak256(toBytes("AuthorizationUsed(address,bytes32)")).toLowerCase();
const TRANSFER_TOPIC = keccak256(toBytes("Transfer(address,address,uint256)")).toLowerCase();
const TX_HASH_RE = /^0x[0-9a-f]{64}$/i;
const UINT256_WORD_RE = /^0x[0-9a-f]{64}$/i;

export function buildReconciledReceipt(params: {
  protocol: "mpp" | "x402";
  amount: string;
  asset: string;
  payer: `0x${string}`;
  purchaseId: string;
  transaction: `0x${string}`;
}): PaymentReceiptSummary {
  const timestamp = new Date().toISOString();
  const payer = getAddress(params.payer);
  const mppHeaderValue = Receipt.serialize({
    method: "evm",
    status: "success",
    timestamp,
    reference: params.transaction,
  });
  if (params.protocol === "x402") {
    const headerValue = Header.encodePaymentResponse({
      success: true,
      transaction: params.transaction,
      network: PAYMENT_NETWORK,
      payer,
    });
    return {
      protocol: "x402",
      method: "evm/charge",
      status: "settled",
      amount: params.amount,
      asset: params.asset,
      network: PAYMENT_NETWORK,
      payer,
      reference: params.transaction,
      purchaseId: params.purchaseId,
      headerName: "PAYMENT-RESPONSE",
      headerValue,
      mppHeaderValue,
      timestamp,
    };
  }
  return {
    protocol: "mpp",
    method: "evm/charge",
    status: "settled",
    amount: params.amount,
    asset: params.asset,
    network: PAYMENT_NETWORK,
    payer,
    reference: params.transaction,
    purchaseId: params.purchaseId,
    headerName: "Payment-Receipt",
    headerValue: mppHeaderValue,
    timestamp,
  };
}

export function createPaymentGate(options: MppxOptions): PaymentGate {
  const facilitator = options.facilitator ??
    httpFacilitator(options.facilitatorUrl ?? DEFAULT_FACILITATOR_URL);

  function charge(facade: FacilitatorLike, quote: PaymentQuote) {
    const mppx = Mppx.create({
      secretKey: options.secretKey,
      realm: options.realm,
      methods: [
        evm.charge({
          currency: PAYMENT_ASSET,
          recipient: options.recipient,
          x402: { facilitator: facade, routeBinding: "resource" },
        }),
      ],
    });
    return mppx.charge({
      amount: quote.amount,
      description: "NanoFetch observation",
      scope: "nanofetch:observe",
      // MPP and mppx-bound x402 sign these terms. Standard x402 binds the resource URL.
      meta: { requestHash: quote.requestHash },
    });
  }

  // Check the configuration at startup, even if the first request uses an API key.
  charge(facilitator, { amount: "0.001", requestHash: "startup" });

  return {
    async precheckMppx(request, quote) {
      let payer: string | undefined;
      let verifyCalled = false;
      const runCharge = charge({
        verify: (payload, requirements) => {
          verifyCalled = true;
          return facilitator.verify(payload, requirements);
        },
        async settle(payload, requirements) {
          if ("authorization" in payload.payload) payer = payload.payload.authorization.from;
          // mppx renders this receipt internally. Never send it to the client.
          return { success: true, network: requirements.network, transaction: "pending" };
        },
      }, quote);
      let result: Awaited<ReturnType<typeof runCharge>>;
      try {
        result = await runCharge(request);
      } catch {
        const fresh = await runCharge(new Request(request.url, { method: request.method }));
        if (fresh.status !== 200) return { ok: false, response: fresh.challenge };
        return { ok: false, response: new Response(null, { status: 402 }) };
      }
      if (result.status !== 200) {
        if (!verifyCalled && result.challenge.status >= 500) {
          const fresh = await runCharge(new Request(request.url, { method: request.method }));
          if (fresh.status !== 200) return { ok: false, response: fresh.challenge };
        }
        return { ok: false, response: result.challenge };
      }
      if (!payer) throw new Error("The payment does not contain an EIP-3009 payer.");
      return { ok: true, payer };
    },

    async settleMppx(request, quote, payment) {
      let transaction: string | undefined;
      let outcome: "rejected" | "unknown" = "rejected";
      const result = await charge({
        verify: (payload, requirements) => facilitator.verify(payload, requirements),
        async settle(payload, requirements) {
          // A transport failure does not prove that the transfer failed.
          outcome = "unknown";
          const settled = await facilitator.settle(payload, requirements);
          if (settled.success) transaction = settled.transaction;
          else outcome = "rejected";
          return settled;
        },
      }, quote)(request);

      if (result.status !== 200) return { ok: false, response: result.challenge, outcome };
      const headers = result.withReceipt(new Response()).headers;
      const headerName = payment.protocol === "mpp" ? "Payment-Receipt" : "PAYMENT-RESPONSE";
      const headerValue = headers.get(headerName);
      if (!transaction || !headerValue) throw new Error("The facilitator did not return a receipt.");

      const nativeReceipt = headers.get("Payment-Receipt");
      return {
        ok: true,
        withReceipt: (response) => result.withReceipt(response),
        receipt: {
          protocol: payment.protocol,
          method: "evm/charge",
          status: "settled",
          amount: quote.amount,
          asset: "USDC",
          network: PAYMENT_NETWORK,
          payer: payment.payer,
          reference: transaction,
          purchaseId: payment.purchaseId,
          headerName,
          headerValue,
          timestamp: nativeReceipt ? Receipt.deserialize(nativeReceipt).timestamp : new Date().toISOString(),
          // x402 responses carry both headers. Persist both wire values for replay.
          ...(payment.protocol === "x402" && nativeReceipt ? { mppHeaderValue: nativeReceipt } : {}),
        },
      };
    },

    ...(options.verifyOnChainSettlement || options.rpcUrl ? {
      async checkSettled(params) {
        if (!isAddress(params.from) || !isAddress(params.to) || !TX_HASH_RE.test(params.nonce)) {
          return null;
        }
        if (params.to.toLowerCase() !== options.recipient.toLowerCase()) {
          return null;
        }
        let expectedValue: bigint;
        try {
          expectedValue = BigInt(params.value);
          const requiredValue = parseUnits(params.amount, PAYMENT_ASSET.decimals);
          if (expectedValue < requiredValue) return null;
        } catch {
          return null;
        }
        if (options.verifyOnChainSettlement) {
          return options.verifyOnChainSettlement(params);
        }

        const paddedFrom = pad(getAddress(params.from), { size: 32 }).toLowerCase();
        const paddedRecipient = pad(getAddress(options.recipient), { size: 32 }).toLowerCase();
        const nonceLower = params.nonce.toLowerCase();
        const assetLower = PAYMENT_ASSET.address.toLowerCase();

        const blockHex = await rpcCall(options.rpcUrl!, "eth_blockNumber", []);
        if (typeof blockHex !== "string" || !/^0x[0-9a-f]+$/i.test(blockHex)) return null;
        const latestBlock = BigInt(blockHex);
        const fromBlock = latestBlock > 9_000n ? latestBlock - 9_000n : 0n;

        const logs = await rpcCall(options.rpcUrl!, "eth_getLogs", [{
          address: PAYMENT_ASSET.address,
          fromBlock: `0x${fromBlock.toString(16)}`,
          toBlock: "latest",
          topics: [AUTH_USED_TOPIC, paddedFrom, nonceLower],
        }]);
        if (!Array.isArray(logs)) return null;

        const txHashes = new Set<string>();
        for (const entry of logs) {
          if (!entry || typeof entry !== "object") continue;
          const log = entry as Record<string, unknown>;
          if (log["removed"] === true) continue;
          if (typeof log["address"] === "string" && log["address"].toLowerCase() !== assetLower) continue;
          const txHash = log["transactionHash"];
          if (typeof txHash === "string" && TX_HASH_RE.test(txHash)) {
            txHashes.add(txHash.toLowerCase());
          }
        }

        for (const txHash of txHashes) {
          const receipt = await rpcCall(options.rpcUrl!, "eth_getTransactionReceipt", [txHash]);
          if (!receipt || typeof receipt !== "object") continue;
          const rec = receipt as Record<string, unknown>;
          if (typeof rec["status"] !== "string" || rec["status"].toLowerCase() !== "0x1") continue;
          if (!Array.isArray(rec["logs"])) continue;

          let hasAuthUsed = false;
          let hasTransfer = false;
          for (const rawLog of rec["logs"]) {
            if (!rawLog || typeof rawLog !== "object") continue;
            const log = rawLog as Record<string, unknown>;
            if (log["removed"] === true) continue;
            if (typeof log["address"] !== "string" || log["address"].toLowerCase() !== assetLower) continue;
            const topics = Array.isArray(log["topics"]) ? log["topics"] : [];
            const topic0 = typeof topics[0] === "string" ? topics[0].toLowerCase() : "";
            const topic1 = typeof topics[1] === "string" ? topics[1].toLowerCase() : "";
            const topic2 = typeof topics[2] === "string" ? topics[2].toLowerCase() : "";
            if (topic0 === AUTH_USED_TOPIC && topic1 === paddedFrom && topic2 === nonceLower) {
              hasAuthUsed = true;
            }
            if (
              topic0 === TRANSFER_TOPIC &&
              topic1 === paddedFrom &&
              topic2 === paddedRecipient &&
              typeof log["data"] === "string" &&
              UINT256_WORD_RE.test(log["data"]) &&
              BigInt(log["data"]) === expectedValue
            ) {
              hasTransfer = true;
            }
          }
          if (hasAuthUsed && hasTransfer) {
            return { transaction: txHash as `0x${string}` };
          }
        }
        return null;
      },
    } : {}),
  };
}

function httpFacilitator(configuredUrl: string): FacilitatorLike {
  const baseUrl = configuredUrl.replace(/\/+$/, "");
  async function call(path: "verify" | "settle", paymentPayload: Types.PaymentPayload, paymentRequirements: Types.PaymentRequirements) {
    const response = await fetch(`${baseUrl}/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements }),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status >= 500) throw new Error("The payment facilitator is unavailable.");
    const result: unknown = await response.json();
    return result;
  }
  return {
    async verify(payload, requirements) {
      return Types.VerifyResponseSchema.parse(await call("verify", payload, requirements));
    },
    async settle(payload, requirements) {
      return Types.SettleResponseSchema.parse(await call("settle", payload, requirements));
    },
  };
}

async function rpcCall(rpcUrl: string, method: string, params: unknown[]): Promise<unknown> {
  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    redirect: "error",
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) return null;
  const json: unknown = await response.json();
  if (!json || typeof json !== "object") return null;
  if ("error" in json && json.error != null) return null;
  return "result" in json ? json.result : null;
}
