import {
  decodePaymentRequiredHeader,
  decodePaymentSignatureHeader,
  decodePaymentResponseHeader,
  encodePaymentRequiredHeader,
  encodePaymentSignatureHeader,
  encodePaymentResponseHeader,
  HTTPFacilitatorClient,
  type FacilitatorClient,
} from "@x402/core/http";
import type { PaymentRequirements } from "@x402/core/types";
import {
  createEd25519Signer,
  ExactStellarScheme,
  STELLAR_TESTNET_CAIP2,
  USDC_TESTNET_ADDRESS,
} from "@x402/stellar";
import { Networks, Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { isDeepStrictEqual } from "node:util";

const network = STELLAR_TESTNET_CAIP2;
const resource = { url: "https://demo.invalid/price", mimeType: "application/octet-stream" };

export function terms(payTo: string): PaymentRequirements {
  return {
    scheme: "exact",
    network,
    asset: USDC_TESTNET_ADDRESS,
    amount: "100000",
    payTo,
    maxTimeoutSeconds: 60,
    extra: { areFeesSponsored: true },
  };
}

export async function facilitator() {
  const url = new URL(process.env.X402_FACILITATOR_URL ?? "https://www.x402.org/facilitator");
  if (url.protocol !== "https:" || url.username || url.password) throw new Error("Invalid facilitator URL");
  const token = process.env.X402_BEARER_TOKEN;
  const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
  const client = new HTTPFacilitatorClient({
    url: url.href,
    createAuthHeaders: headers
      ? async () => ({ supported: headers, verify: headers, settle: headers })
      : undefined,
  });
  const supported = await client.getSupported();
  if (
    !supported.kinds.some(
      (k) =>
        k.network === network &&
        k.x402Version === 2 &&
        k.scheme === "exact" &&
        k.extra?.areFeesSponsored === true,
    )
  ) {
    throw new Error("Facilitator lacks sponsored Stellar Testnet payments");
  }
  return client;
}

// The seller and buyer share a process. Only the facilitator and RPC use the network.
export function seller(
  offer: PaymentRequirements,
  client: Pick<FacilitatorClient, "verify" | "settle">,
  deliver: () => Promise<Uint8Array>,
) {
  let redeemed = false;
  return async (request: Request) => {
    const header = request.headers.get("payment-signature");
    if (!header) {
      const required = encodePaymentRequiredHeader({ x402Version: 2, resource, accepts: [offer] });
      return new Response(null, { status: 402, headers: { "payment-required": required } });
    }
    const payment = decodePaymentSignatureHeader(header);
    if (
      redeemed ||
      payment.x402Version !== 2 ||
      !isDeepStrictEqual(payment.accepted, offer) ||
      payment.resource?.url !== resource.url
    )
      throw new Error("Invalid payment");
    redeemed = true;
    const verified = await client.verify(payment, offer);
    if (verified.isValid !== true) throw new Error("Payment rejected");
    const settled = await client.settle(payment, offer);
    if (
      settled.success !== true ||
      settled.network !== network ||
      !/^[a-f0-9]{64}$/i.test(settled.transaction) ||
      (settled.amount !== undefined && settled.amount !== offer.amount)
    ) {
      throw new Error("Settlement failed");
    }
    return new Response(Buffer.from(await deliver()), {
      headers: {
        "payment-response": encodePaymentResponseHeader(settled),
        "content-type": resource.mimeType,
      },
    });
  };
}

export async function buy(serve: ReturnType<typeof seller>, payTo: string, secret: string, rpcUrl: string) {
  const challenge = await serve(new Request(resource.url));
  const header = challenge.headers.get("payment-required");
  if (challenge.status !== 402 || !header) throw new Error("Missing challenge");
  const required = decodePaymentRequiredHeader(header);
  const accepted = terms(payTo);
  if (
    required.x402Version !== 2 ||
    required.resource.url !== resource.url ||
    !isDeepStrictEqual(required.accepts, [accepted])
  )
    throw new Error("Unexpected price or payee");
  const scheme = new ExactStellarScheme(createEd25519Signer(secret, network), { url: rpcUrl });
  const signed = await scheme.createPaymentPayload(2, accepted);
  const encoded = signed.payload.transaction;
  if (typeof encoded !== "string") throw new Error("Missing authorization");
  // Stellar's x402 quickstart sets a one-stroop fee on the sponsored envelope.
  const tx = new Transaction(encoded, Networks.TESTNET);
  const envelope = tx.toEnvelope();
  if (envelope.type !== "envelopeTypeTx" || envelope.value.tx.ext.type !== "sorobanData") {
    throw new Error("Expected a Soroban transfer");
  }
  const transaction = TransactionBuilder.cloneFrom(tx, {
    fee: "1",
    networkPassphrase: Networks.TESTNET,
    sorobanData: envelope.value.tx.ext.value,
  })
    .build()
    .toXdr();
  const signature = encodePaymentSignatureHeader({
    x402Version: 2,
    accepted,
    resource,
    payload: { transaction },
  });
  const response = await serve(new Request(resource.url, { headers: { "payment-signature": signature } }));
  const receipt = response.headers.get("payment-response");
  if (!response.ok || !receipt) throw new Error("Missing settlement");
  const result = decodePaymentResponseHeader(receipt);
  if (!result.success || result.network !== network) throw new Error("Invalid settlement");
  process.stdout.write(`USDC settlement ${result.transaction}\n`);
  return new Uint8Array(await response.arrayBuffer());
}
