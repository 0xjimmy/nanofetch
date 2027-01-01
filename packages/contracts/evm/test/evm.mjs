import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createBlock } from "@ethereumjs/block";
import { Common, Mainnet, Hardfork } from "@ethereumjs/common";
import { createLegacyTx } from "@ethereumjs/tx";
import { createAccount, createAddressFromPrivateKey, createAddressFromString } from "@ethereumjs/util";
import { createVM, runTx } from "@ethereumjs/vm";
import { concat, getBytes, hexlify, Interface, keccak256, id } from "ethers";
import { compile, verifierSources } from "../release.mjs";
import { strictVerifier } from "../strict-verifier.mjs";

const sources = {};
for (const file of [...verifierSources, "src/ReceiptVerifier.sol", "src/PriceConsumer.sol", "test/Harness.sol"]) {
  sources[file] = { content: readFileSync(file, "utf8") };
}
const gnark = readFileSync("../testdata/Verifier.sol", "utf8");
sources["Verifier.sol"] = { content: strictVerifier(gnark) };
sources["Dual.sol"] = { content: strictVerifier(readFileSync("../testdata/dual/Verifier.sol", "utf8")) };
sources["Raw.sol"] = { content: gnark };
const contracts = compile(sources);

export const verifierHash = keccak256("0x" + contracts["Verifier.sol"].Verifier.evm.deployedBytecode.object);
export const now = 1_800_000_000;
export const address = createAddressFromString;

export async function chain() {
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Osaka });
  const vm = await createVM({ common });
  const key = getBytes(id("NanoFetch in-memory VM test sender"));
  const sender = createAddressFromPrivateKey(key);
  await vm.stateManager.putAccount(sender, createAccount({ balance: 10n ** 20n }));
  let nonce = 0n;

  async function send(to, data, { time = now, error, measure } = {}) {
    const block = createBlock({ header: { timestamp: BigInt(time), gasLimit: 30_000_000n } }, { common });
    const tx = createLegacyTx({
      to, nonce: nonce++, data: getBytes(data), gasLimit: 5_000_000n, gasPrice: 10n ** 10n,
    }, { common }).sign(key);
    const result = await runTx(vm, { tx, block });
    const { exceptionError, returnValue } = result.execResult;
    const value = hexlify(returnValue);
    if (error) {
      assert.equal(exceptionError?.error, "revert", `Expected ${error}, got ${value.slice(0, 66)}`);
      if (error !== true) assert.equal(value.slice(0, 10), keccak256(Buffer.from(error)).slice(0, 10), error);
      return;
    }
    assert.equal(exceptionError, undefined, `${exceptionError?.error}: ${value.slice(0, 130)}`);
    if (measure) console.log(`${measure}: ${result.totalGasSpent} gas, ${tx.data.length} bytes of calldata, ${tx.serialize().length} signed tx bytes`);
    return result.createdAddress?.toString() ?? value;
  }

  async function deploy(file, name, args = [], options) {
    const { abi, evm } = contracts[file][name];
    const iface = new Interface(abi);
    const target = await send(undefined, concat(["0x" + evm.bytecode.object, iface.encodeDeploy(args)]), options);
    if (!target) return;
    return {
      target,
      async call(method, params = [], opts) {
        if (method === "register" && params.length === 4) method = "register(bytes32,uint64,uint64,bytes)";
        if (method === "register" && params.length === 5) method = "register(bytes32,bytes32,uint64,uint64,bytes)";
        const data = await send(address(target), iface.encodeFunctionData(method, params), opts);
        if (data) return iface.decodeFunctionResult(method, data).toArray(true);
      },
    };
  }

  return { vm, deploy, send, sender: sender.toString() };
}
