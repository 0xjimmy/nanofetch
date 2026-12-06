import { isAddress } from "viem";
import type { PaymentNetworkPreset, PaymentNetworkSpec } from "../types.ts";

export const PAYMENT_NETWORK_PRESETS: Record<Exclude<PaymentNetworkPreset, "custom">, PaymentNetworkSpec> = {
  "base-sepolia-usdc": {
    preset: "base-sepolia-usdc",
    chainId: 84532,
    network: "eip155:84532",
    name: "Base Sepolia",
    symbol: "USDC",
    address: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    decimals: 6,
    eip712Name: "USDC",
    eip712Version: "2",
  },
  "base-mainnet-usdc": {
    preset: "base-mainnet-usdc",
    chainId: 8453,
    network: "eip155:8453",
    name: "Base",
    symbol: "USDC",
    address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    decimals: 6,
    eip712Name: "USD Coin",
    eip712Version: "2",
  },
};

export function resolvePaymentNetwork(
  preset: PaymentNetworkPreset = "base-sepolia-usdc",
  custom?: Omit<PaymentNetworkSpec, "preset" | "network">,
): PaymentNetworkSpec {
  if (preset !== "custom") {
    const found = PAYMENT_NETWORK_PRESETS[preset];
    if (!found) throw new Error(`Unknown payment network preset: ${preset}`);
    return found;
  }
  if (!custom) {
    throw new Error("Custom payment network configuration is required when preset is 'custom'.");
  }
  if (!Number.isSafeInteger(custom.chainId) || custom.chainId < 1) {
    throw new Error("Custom payment chainId must be a positive integer.");
  }
  if (!isAddress(custom.address)) {
    throw new Error("Custom payment token address must be a valid EVM address.");
  }
  if (!Number.isSafeInteger(custom.decimals) || custom.decimals < 0 || custom.decimals > 18) {
    throw new Error("Custom payment token decimals must be between 0 and 18.");
  }
  if (!custom.name.trim() || !custom.symbol.trim() || !custom.eip712Name.trim() || !custom.eip712Version.trim()) {
    throw new Error("Custom payment network requires name, symbol, eip712Name, and eip712Version.");
  }
  return {
    preset: "custom",
    chainId: custom.chainId,
    network: `eip155:${custom.chainId}`,
    name: custom.name.trim(),
    symbol: custom.symbol.trim(),
    address: custom.address,
    decimals: custom.decimals,
    eip712Name: custom.eip712Name.trim(),
    eip712Version: custom.eip712Version.trim(),
  };
}
