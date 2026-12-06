import { Mppx, Transport } from "mppx/client/core";
import { evm } from "mppx/evm/client";
import { createWalletClient, custom, defineChain, isAddress, isHex, parseUnits, toFunctionSelector } from "viem";
import type { EIP1193Provider } from "viem";
import { toAccount } from "viem/accounts";
import { base, baseSepolia } from "viem/chains";
import { PAYMENT_NETWORK_PRESETS } from "../../../src/payments/networks.ts";
import type { ObserveGatewayRequest, PaymentNetworkSpec } from "../../../src/types.ts";
import { isRecord, observeInit, observeUrl, readObserveResponse } from "./api.ts";
import type { SavedPaymentAttempt } from "./storage.ts";

export type { SavedPaymentAttempt } from "./storage.ts";

export const CONSUME_SELECTOR = toFunctionSelector("consume(bytes,uint64,uint64,bytes)");

declare global {
  interface Window {
    ethereum?: EIP1193Provider;
  }
}

function walletProvider() {
  if (!window.ethereum) {
    throw new Error("No browser wallet found. Install an EVM wallet or copy the npx mppx command.");
  }
  return window.ethereum;
}

function viemChainFor(network: PaymentNetworkSpec) {
  if (network.chainId === baseSepolia.id) return baseSepolia;
  if (network.chainId === base.id) return base;
  return defineChain({
    id: network.chainId,
    name: network.name,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [] } },
  });
}

function mppxCurrencyFor(network: PaymentNetworkSpec) {
  if (network.preset === "base-sepolia-usdc") return evm.assets.baseSepolia.USDC;
  if (network.preset === "base-mainnet-usdc") return evm.assets.base.USDC;
  return evm.assets.define({
    address: network.address,
    decimals: network.decimals,
    network: network.network as `eip155:${number}`,
    transfer: {
      type: "eip3009",
      name: network.eip712Name,
      version: network.eip712Version,
    },
  });
}

export async function payAndObserve({
  baseUrl,
  body,
  maxAmount,
  protocol,
  requestId,
  paymentNetwork,
  onAttempt,
}: {
  baseUrl: string;
  body: ObserveGatewayRequest;
  maxAmount: string;
  protocol: "mpp" | "x402";
  requestId: string;
  paymentNetwork?: PaymentNetworkSpec;
  onAttempt: (attempt: SavedPaymentAttempt) => void;
}) {
  const network = paymentNetwork ?? PAYMENT_NETWORK_PRESETS["base-sepolia-usdc"];
  const chain = viemChainFor(network);
  const url = new URL(observeUrl(baseUrl, requestId), window.location.origin);
  const wallet = createWalletClient({ chain, transport: custom(walletProvider()) });
  const [address] = await wallet.requestAddresses();
  if (!address) throw new Error("Select an account in your wallet.");
  if (await wallet.getChainId() !== chain.id) {
    await wallet.switchChain({ id: chain.id });
  }
  const maxAtomic = parseUnits(maxAmount, network.decimals);
  const expectedToken = network.address.toLowerCase();
  const account = toAccount({
    address,
    signMessage: () => Promise.reject(new Error("This payment uses an EIP-3009 typed authorization, not message signing.")),
    signTypedData: (parameters) => {
      if (parameters.primaryType !== "TransferWithAuthorization") {
        throw new Error("Unsupported typed-data payment primary type.");
      }
      const domain = parameters.domain;
      if (!isRecord(domain)) throw new Error("The payment is missing its signing domain.");
      const { chainId, name, verifyingContract, version } = domain;
      if ((chainId !== network.chainId && chainId !== BigInt(network.chainId))
        || typeof verifyingContract !== "string" || !isAddress(verifyingContract)
        || verifyingContract.toLowerCase() !== expectedToken
        || name !== network.eip712Name || version !== network.eip712Version) {
        throw new Error(`The payment is not a pinned ${network.name} ${network.symbol} EIP-3009 domain.`);
      }
      const msg = "message" in parameters && isRecord(parameters.message) ? parameters.message : undefined;
      if (!msg || typeof msg.from !== "string" || msg.from.toLowerCase() !== address.toLowerCase()
        || typeof msg.to !== "string" || !isAddress(msg.to)) {
        throw new Error("The payment authorization sender or recipient is invalid.");
      }
      const rawValue = msg.value;
      if (typeof rawValue !== "string" && typeof rawValue !== "number" && typeof rawValue !== "bigint") {
        throw new Error("The payment authorization amount is invalid.");
      }
      const atomicValue = BigInt(rawValue);
      if (atomicValue < 0n || atomicValue > maxAtomic) {
        throw new Error("The payment authorization exceeds your configured maxAmount.");
      }
      return wallet.signTypedData<Record<string, unknown>, string>({
        account: address,
        domain: { chainId, name, verifyingContract, version },
        types: parameters.types ?? {},
        primaryType: parameters.primaryType,
        message: msg,
      });
    },
    signTransaction: () => Promise.reject(new Error("This payment uses a typed signature, not a wallet transaction.")),
  });

  const transport = Transport.http();
  const client = Mppx.create({
    transport: {
      ...transport,
      getChallenges(response, request) {
        const headers = new Headers(response.headers);
        headers.delete(protocol === "mpp" ? "PAYMENT-REQUIRED" : "WWW-Authenticate");
        // Both protocols publish their offers as HTTP headers. Keep only the selected offer.
        return transport.getChallenges(new Response(null, { status: response.status, headers }), request);
      },
    },
    methods: [evm.charge({
      account,
      maxAmount,
      networks: [network.chainId],
      currencies: [mppxCurrencyFor(network)],
    })],
    fetch: (input, init) => {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      const authorization = headers.get("Authorization");
      const paymentSignature = headers.get("PAYMENT-SIGNATURE");
      if ((authorization && /^Payment\s/i.test(authorization)) || paymentSignature) {
        const savedHeaders: Record<string, string> = {};
        if (authorization) savedHeaders["Authorization"] = authorization;
        if (paymentSignature) savedHeaders["PAYMENT-SIGNATURE"] = paymentSignature;
        onAttempt({ url: url.href, body, headers: savedHeaders, jobId: requestId });
      }
      return fetch(input, init);
    },
    acceptPaymentPolicy: "never",
    maxPaymentRetries: 1,
    polyfill: false,
    requireHttps: window.location.protocol === "https:",
  });

  return readObserveResponse(await client.fetch(url, observeInit(body)));
}

export async function replayPaymentAttempt(attempt: SavedPaymentAttempt) {
  const response = await fetch(attempt.url, observeInit(attempt.body, attempt.headers));
  return readObserveResponse(response);
}

export async function submitCalldata({
  chainId,
  consumerAddress,
  trustedConsumerAddress,
  trustedChainId,
  calldata,
}: {
  chainId: number;
  consumerAddress: string;
  trustedConsumerAddress?: string;
  trustedChainId?: number;
  calldata: string;
}) {
  if (trustedChainId === undefined || !Number.isSafeInteger(trustedChainId) || trustedChainId <= 0 || chainId !== trustedChainId) {
    throw new Error("Gateway consumer chain ID does not match the pinned build chain ID.");
  }
  const pinned = trustedConsumerAddress?.trim();
  if (!pinned || !isAddress(pinned)) {
    throw new Error("No trusted build-time consumer contract address is pinned.");
  }
  if (!isAddress(consumerAddress) || consumerAddress.toLowerCase() !== pinned.toLowerCase()) {
    throw new Error("Gateway consumer address does not match the pinned consumer contract.");
  }
  if (!isHex(calldata, { strict: true }) || calldata.length < 10 || calldata.length % 2 !== 0
    || calldata.slice(0, 10).toLowerCase() !== CONSUME_SELECTOR) {
    throw new Error("The gateway returned disallowed consumer calldata.");
  }
  const targetChain = trustedChainId === baseSepolia.id
    ? baseSepolia
    : trustedChainId === base.id
      ? base
      : defineChain({
        id: trustedChainId,
        name: `Chain ${trustedChainId}`,
        nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
        rpcUrls: { default: { http: [] } },
      });
  const wallet = createWalletClient({ chain: targetChain, transport: custom(walletProvider()) });
  const [account] = await wallet.requestAddresses();
  if (!account) throw new Error("Select an account in your wallet.");
  if (await wallet.getChainId() !== trustedChainId) await wallet.switchChain({ id: trustedChainId });
  if (await wallet.getChainId() !== trustedChainId) throw new Error(`Switch the wallet to chain ${trustedChainId}.`);
  return wallet.sendTransaction({ account, to: pinned, data: calldata, chain: targetChain });
}
