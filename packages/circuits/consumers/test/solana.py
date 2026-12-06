"""Run a signed v0 price update and a replay against a local Solana VM."""
from pathlib import Path
import hashlib
import json
import sys
from solders.account import Account
from solders.compute_budget import set_compute_unit_limit
from solders.instruction import AccountMeta, Instruction
from solders.keypair import Keypair
from solders.litesvm import LiteSVM
from solders.message import MessageV0
from solders.pubkey import Pubkey
from solders.system_program import ID
from solders.transaction import VersionedTransaction
from solders.transaction_metadata import TransactionMetadata

directory = Path(sys.argv[1])
vm = LiteSVM()
payer = Keypair()
program = Keypair.from_seed(bytes([2])*32).pubkey()
state = Keypair.from_seed(bytes([3])*32)
key_account = Pubkey.new_unique()
vm.airdrop(payer.pubkey(), 10**10)
key = (directory / "compact.key").read_bytes()
data = (directory / "input.bin").read_bytes()
vm.add_program_from_file(program, Path(sys.argv[2]))
vm.set_account(state.pubkey(), Account(10**8, bytes(242), program))
vm.set_account(key_account, Account(10**8, key, ID))
clock = vm.get_clock()
clock.unix_timestamp = int.from_bytes(data[24:32], "big")//1000 + 1
vm.set_clock(clock)
def submit(payload, other, *, init=False, budget=350000):
    accounts = [AccountMeta(state.pubkey(), init, True), other]
    ins = [set_compute_unit_limit(budget), Instruction(program, payload, accounts)]
    message = MessageV0.try_compile(payer.pubkey(), ins, [], vm.latest_blockhash())
    tx = VersionedTransaction(message, [payer,state] if init else [payer])
    return vm.send_transaction(tx), len(bytes(tx))
authority = AccountMeta(payer.pubkey(), True, False)
readonly = AccountMeta(key_account, False, False)
archived = (directory / "pins.bin").exists()
policy = (directory / "pins.bin").read_bytes() if archived else (1).to_bytes(32,"big")+(2).to_bytes(32,"big")
pins = hashlib.sha256(key).digest() + policy
limits = b"".join(v.to_bytes(8,"big") for v in (0,0,10000,60000,5000,0))
for r,_ in [submit(bytes([0])+pins+limits+data[32:33],authority,init=True),submit(bytes([1])+bytes(32),authority)]:
    assert isinstance(r,TransactionMetadata), str(r)
if archived:
    # Restore the outstanding challenge at the time of the recorded hardware request.
    account = vm.get_account(state.pubkey())
    snapshot = bytearray(account.data)
    snapshot[186:218] = data[41:73]
    vm.set_account(state.pubkey(), Account(account.lamports, bytes(snapshot), program))
assert bytes(vm.get_account(state.pubkey()).data)[186:218] == data[41:73]
for offset in (0,64,192,256,320):
    altered = bytearray(data)
    altered[91+offset:123+offset] = bytes([255])*32
    rejected,_ = submit(bytes([2])+bytes(altered),readonly)
    assert not isinstance(rejected,TransactionMetadata)
assert bytes(vm.get_account(state.pubkey()).data)[186:218] == data[41:73]
r,size = submit(bytes([2])+data,readonly)
assert isinstance(r,TransactionMetadata), str(r)
assert int.from_bytes(bytes(vm.get_account(state.pubkey()).data)[226:242],"big")==int.from_bytes(data[75:91], "big")
# Different budget creates a distinct transaction signature for the replay.
replay,_ = submit(bytes([2])+data,readonly,budget=349999)
assert not isinstance(replay,TransactionMetadata)
print(json.dumps({"signedV0Bytes":size,"computeUnits":r.compute_units_consumed(),"invalidPointsRejected":5,"replayRejected":True}))
