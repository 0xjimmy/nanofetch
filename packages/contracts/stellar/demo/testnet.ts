import {
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { DEFAULT_TESTNET_RPC_URL } from "@x402/stellar";
import { prepare } from "./arguments";
import { buy, facilitator, seller, terms } from "./payment";

let step = "configuration";
async function main() {
  const secret = process.env.STELLAR_TESTNET_SECRET;
  const payTo = process.env.X402_PAY_TO;
  if (
    !secret ||
    !StrKey.isValidEd25519SecretSeed(secret) ||
    !payTo ||
    !StrKey.isValidEd25519PublicKey(payTo)
  ) {
    throw new Error("Missing Testnet accounts");
  }
  const payer = Keypair.fromSecret(secret);
  if (payer.publicKey() === payTo) throw new Error("Payee must differ from buyer");
  const url = process.env.STELLAR_RPC_URL ?? DEFAULT_TESTNET_RPC_URL;
  const server = new rpc.Server(url);
  step = "Testnet RPC and facilitator checks";
  const network = await server.getNetwork();
  if (network.passphrase !== Networks.TESTNET || Number(network.protocolVersion) !== 30) {
    throw new Error("Requires Stellar Testnet Protocol 30");
  }
  const client = await facilitator();
  const clock = async () => {
    const now = Number((await server.getLatestLedger()).closeTime) * 1000;
    if (!Number.isSafeInteger(now) || now <= 0) throw new Error("Invalid ledger time");
    return now;
  };
  async function build(op: xdr.Operation) {
    const account = await server.getAccount(payer.publicKey());
    return new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
      .addOperation(op)
      .setTimeout(90)
      .build();
  }
  async function submit(name: string, op: xdr.Operation, maxFeeStroops = 10_000_000n) {
    step = name;
    const tx = await server.prepareTransaction(await build(op));
    if (BigInt(tx.fee) > maxFeeStroops) {
      throw new Error(`Fee ${tx.fee} exceeds cap ${maxFeeStroops}`);
    }
    tx.sign(payer);
    const sent = await server.sendTransaction(tx);
    if (sent.status !== "PENDING") throw new Error("Submission failed");
    process.stdout.write(`${name} ${sent.hash}\n`);
    const result = await server.pollTransaction(sent.hash, { attempts: 30 });
    if (result.status !== rpc.Api.GetTransactionStatus.SUCCESS || !result.returnValue) {
      throw new Error("Transaction failed");
    }
    return result.returnValue;
  }

  step = "Wasm and session proof";
  const wasm = await Bun.file(
    import.meta.dir + "/../target/wasm32v1-none/release/nanofetch_stellar.wasm",
  ).bytes();
  const address = Address.fromString(payer.publicKey());
  const args = prepare(address, await clock());
  // Uploading a 15 KB Wasm pays one-time Soroban ledger rent (~3.5 XLM on Testnet).
  const hash = await submit("upload", Operation.uploadContractWasm({ wasm }), 50_000_000n);
  const wasmHash: unknown = scValToNative(hash);
  if (!(wasmHash instanceof Uint8Array) || wasmHash.length !== 32) throw new Error("Invalid Wasm hash");
  const deployed = await submit(
    "deploy",
    Operation.createCustomContract({
      address,
      wasmHash,
      constructorArgs: args.constructorArgs,
    }),
  );
  const contract = new Contract(Address.fromScVal(deployed).toString());
  process.stdout.write(`Contract ${contract.contractId()}\n`);
  await submit("register", contract.call("register", ...args.register));

  // Simulate both failures before payment. An RPC timeout never counts as rejection.
  const now = await clock();
  step = "valid receipt simulation";
  const control = await server.simulateTransaction(
    await build(contract.call("consume_price", ...args.receipt(now))),
  );
  if (!rpc.Api.isSimulationSuccess(control) || !control.result) throw new Error("Control failed");
  // Some hosts map the ML-DSA trap to Context/InvalidAction at the Wasm boundary.
  for (const [label, call, reason] of [
    ["tampered", args.receipt(now, true), /Error\((?:Crypto, InvalidInput|Context, InvalidAction)\)/],
    ["stale", args.receipt(now - 31_000), /Error\(Contract, #9\)/],
  ] as const) {
    step = label + " rejection";
    const simulation = await server.simulateTransaction(await build(contract.call("consume_price", ...call)));
    if (!rpc.Api.isSimulationError(simulation) || !reason.test(simulation.error)) {
      throw new Error("Unexpected simulation result");
    }
    process.stdout.write(`Rejected ${label} receipt\n`);
  }
  step = "x402 payment and delivery";
  const serve = seller(terms(payTo), client, async () => nativeToScVal(args.receipt(await clock())).toXdr());
  const paid = xdr.ScVal.fromXdr(await buy(serve, payTo, secret, url));
  if (paid.type !== "scvVec" || paid.value?.length !== 4) throw new Error("Invalid receipt");
  const result: unknown = scValToNative(
    await submit("consume_price", contract.call("consume_price", ...paid.value)),
  );
  if (!result || typeof result !== "object" || !("price" in result) || result.price !== 400000100n) {
    throw new Error("Unexpected price");
  }
  process.stdout.write(`Accepted price ${result.price}\n`);
}

main().catch(() => {
  // Do not print SDK errors. They can include credentials or signed requests.
  process.stderr.write(`Demo stopped at ${step}. Check transaction status before retrying.\n`);
  process.exitCode = 1;
});
