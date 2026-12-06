"""Mine a consumer update and replay on a local EVM with the disposable transcript."""
from pathlib import Path
import json
import os
import subprocess
import sys

from unittest.mock import patch
from eth_tester import EthereumTester, PyEVMBackend
from web3 import Web3, EthereumTesterProvider

directory = Path(sys.argv[1])
source = Path(__file__).resolve().parents[1] / "evm/PriceConsumer.sol"
contracts = json.loads(subprocess.check_output([
    os.environ.get("SOLC", "solc"), "--via-ir", "--optimize", "--evm-version", "prague",
    "--combined-json", "abi,bin,bin-runtime,storage-layout", source, directory / "Verifier.sol"
]))["contracts"]
data = (directory / "input.bin").read_bytes()
payload = data[16:91]
observed_seconds = int.from_bytes(payload[8:16], "big") // 1000
archived = (directory / "pins.bin").exists()
# Start the chain before the recorded observation so the consumer can use its own clock.
patch("eth._utils.headers.eth_now", return_value=observed_seconds - 30).start()
params = PyEVMBackend.generate_genesis_params(overrides={"timestamp": observed_seconds - 30})
tester = EthereumTester(backend=PyEVMBackend(genesis_parameters=params))
w3 = Web3(EthereumTesterProvider(tester))
payer = w3.eth.accounts[0]
def deploy(name, *args):
    definition = next(c for k, c in contracts.items() if k.endswith(":" + name))
    factory = w3.eth.contract(abi=definition["abi"], bytecode=definition["bin"])
    receipt = w3.eth.wait_for_transaction_receipt(factory.constructor(*args).transact({"from": payer}))
    assert receipt.status == 1
    return w3.eth.contract(address=receipt.contractAddress, abi=definition["abi"])

def word(i):
    return i.to_bytes(32, "big")

bounds = [int.from_bytes(data[i:i+8], "big") for i in (0,8)]
verifier = deploy("Verifier")
context = bytes.fromhex("150a76c91ead9707852d4d2205ade857d53e5566a2c9c2d4b2a0c10d3cdf468b")
pins = (directory / "pins.bin").read_bytes() if archived else word(1) + word(2)
consumer = deploy("PriceConsumer", verifier.address, Web3.keccak(w3.eth.get_code(verifier.address)),
                  (pins[:32], pins[32:], context, 0, 0, 10000, 60000, 5000, 0, bool(payload[16])))
tester.time_travel(observed_seconds)
if archived:
    # Restore the outstanding challenge from this archived hardware request.
    # The transaction below executes the deployed consumer bytecode without changes.
    layout = next(c["storage-layout"] for k, c in contracts.items() if k.endswith(":PriceConsumer"))
    slot = next(int(s["slot"]) for s in layout["storage"] if s["label"] == "pendingChallenge")
    chain = tester.backend.chain
    state = chain.get_vm().state
    state.set_storage(bytes.fromhex(consumer.address[2:]), slot, int.from_bytes(payload[25:57], "big"))
    state.persist()
    chain.header = chain.header.copy(state_root=state.state_root)
    tester.mine_blocks(1)
else:
    consumer.functions.issue(word(0)).transact({"from": payer})
assert consumer.functions.pendingChallenge().call() == payload[25:57]
call = consumer.functions.consume(payload, *bounds, data[91:])
def send():
    return w3.eth.wait_for_transaction_receipt(call.transact({"from": payer, "gas": 1000000}))
# A failed proof must leave the one-time challenge available for the valid update.
for offset in (0,64,192,256,320):
    altered = bytearray(data[91:])
    altered[offset:offset+32] = bytes([255])*32
    bad = consumer.functions.consume(payload,*bounds,bytes(altered))
    receipt = w3.eth.wait_for_transaction_receipt(bad.transact({"from":payer,"gas":1000000}))
    assert receipt.status == 0
assert consumer.functions.pendingChallenge().call() == payload[25:57]
first = send()
assert first.status == 1 and consumer.functions.latestPrice().call() == int.from_bytes(payload[59:], "big")
assert send().status == 0
calldata = bytes(w3.eth.get_transaction(first.transactionHash).input)
intrinsic = 21000 + sum(4 if byte == 0 else 16 for byte in calldata)
print(json.dumps({"gas": first.gasUsed, "executionGas": first.gasUsed - intrinsic,
                  "intrinsicGas": intrinsic, "calldataBytes":len(calldata),
                  "consumerRuntimeBytes": len(w3.eth.get_code(consumer.address)),
                  "verifierRuntimeBytes": len(w3.eth.get_code(verifier.address)), "invalidPointsRejected": 5, "replayRejected": True}))
