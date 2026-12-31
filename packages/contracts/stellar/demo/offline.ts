// Serialize the same contract arguments used on Testnet for the Rust Wasm test.
import { Keypair, Address, nativeToScVal } from "@stellar/stellar-sdk";
import { prepare } from "./arguments";

const now = 1800000059000;
const args = prepare(Address.fromString(Keypair.random().publicKey()), now);
const calls = [
  args.constructorArgs,
  args.register,
  args.receipt(now, true),
  args.receipt(now - 31_000),
  args.receipt(now),
];
await Bun.write(Bun.stdout, nativeToScVal(calls).toXdr());
