import { expect, test } from "bun:test";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { Keypair } from "@stellar/stellar-sdk";
import { seller, terms } from "./payment";

const offer = terms(Keypair.random().publicKey());
const url = "https://demo.invalid/price";
const signed = (amount = offer.amount) =>
  new Request(url, {
    headers: {
      "payment-signature": encodePaymentSignatureHeader({
        x402Version: 2,
        resource: { url },
        accepted: { ...offer, amount },
        payload: { transaction: "stub" },
      }),
    },
  });

test("the seller checks the offer and settles once before delivery", async () => {
  const steps: string[] = [];
  const serve = seller(
    offer,
    {
      async verify() {
        steps.push("verify");
        return { isValid: true };
      },
      async settle() {
        steps.push("settle");
        return { success: true, transaction: "a".repeat(64), network: offer.network };
      },
    },
    async () => {
      steps.push("deliver");
      return Uint8Array.of(1);
    },
  );
  const challenge = await serve(new Request(url));
  expect(challenge.status).toBe(402);
  expect(decodePaymentRequiredHeader(challenge.headers.get("payment-required") ?? "").accepts).toEqual([
    offer,
  ]);
  await expect(serve(signed("1"))).rejects.toThrow();
  expect(steps).toEqual([]);
  const result = await serve(signed());
  expect(result.status).toBe(200);
  expect(result.headers.has("payment-response")).toBe(true);
  await expect(serve(signed())).rejects.toThrow();
  expect(steps).toEqual(["verify", "settle", "deliver"]);
});

test("verification and settlement failures both block delivery", async () => {
  for (const isValid of [true, false]) {
    let delivered = false;
    const serve = seller(
      offer,
      {
        async verify() {
          return { isValid };
        },
        async settle() {
          return { success: false, transaction: "", network: offer.network };
        },
      },
      async () => {
        delivered = true;
        return Uint8Array.of(1);
      },
    );
    await expect(serve(signed())).rejects.toThrow(isValid ? "Settlement failed" : "Payment rejected");
    expect(delivered).toBe(false);
  }
});
