use litesvm::{types::TransactionResult, LiteSVM};
use serde_json::Value;
use solana_account::Account;
use solana_address::Address;
use solana_clock::Clock;
use solana_compute_budget_interface::ComputeBudgetInstruction;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_signer::Signer;
use solana_transaction::Transaction;

const PROGRAM: Address = Address::new_from_array([35; 32]);
const SYSTEM: Address = Address::new_from_array([0; 32]);
const SOURCE: Address = Address::new_from_array([77; 32]);
const ELF: &str = "../target/sbpf-solana-solana/release/nanofetch_svm.so";
const PROOF: &[u8; 576] = include_bytes!("../../../testdata/proof.bin");

fn bytes(value: &Value) -> Vec<u8> {
    hex::decode(&value.as_str().unwrap()[2..]).unwrap()
}

struct Case {
    vm: LiteSVM,
    signer: Keypair,
    session: Address,
    price: Address,
    register: Instruction,
    receipt: Instruction,
    payload: Vec<u8>,
}

impl Case {
    fn new() -> Self {
        Self::with_elf(ELF)
    }

    fn with_elf(path: &str) -> Self {
        let mut features = LiteSVM::mainnet_feature_set();
        assert!(features.is_active(&agave_feature_set::enable_bls12_381_syscall::ID));
        features.activate(&agave_feature_set::enable_big_mod_exp_syscall::ID, 0);
        Self::using(features, path).unwrap()
    }

    fn using(features: agave_feature_set::FeatureSet, path: &str) -> Option<Self> {
        let mut vm = LiteSVM::default()
            .with_feature_set(features)
            .with_builtins()
            .with_lamports(10_000_000_000)
            .with_sysvars()
            .with_sigverify(true)
            .with_blockhash_check(true)
            .with_transaction_history(0);
        vm.add_program(PROGRAM, &std::fs::read(path).unwrap())
            .ok()?;
        let mut clock = vm.get_sysvar::<Clock>();
        clock.unix_timestamp = 1_800_000_001;
        vm.set_sysvar(&clock);
        let signer = Keypair::new();
        let payer = signer.pubkey();
        vm.airdrop(&payer, 1_000_000_000).unwrap();
        let reg: Value = serde_json::from_str(include_str!(
            "../../../../../docs/examples/registration.json"
        ))
        .unwrap();
        let obs: Value = serde_json::from_str(include_str!(
            "../../../../../docs/examples/observation.json"
        ))
        .unwrap();
        let s = &reg["session"];
        let key = bytes(&s["keyHash"]);
        let session = Address::find_program_address(
            &[b"session", &bytes(&s["deploymentId"]), &key],
            &PROGRAM,
        )
        .0;
        let price = Address::find_program_address(
            &[b"price", &bytes(&obs["expected"]["feedId"])],
            &PROGRAM,
        )
        .0;
        let mut data = vec![0];
        data.extend_from_slice(&key);
        for field in ["issuedAtMs", "expiresAtMs"] {
            data.extend_from_slice(&s[field].as_u64().unwrap().to_be_bytes());
        }
        data.extend_from_slice(PROOF);
        let accounts = |target| {
            vec![
                AccountMeta::new(payer, true),
                AccountMeta::new(target, false),
                AccountMeta::new_readonly(SYSTEM, false),
            ]
        };
        let register = Instruction {
            program_id: PROGRAM,
            accounts: accounts(session),
            data,
        };
        let mut data = vec![1];
        data.extend(bytes(&obs["expected"]["receipt"]));
        data.extend(bytes(&s["publicKey"]));
        let mut inputs = accounts(price);
        inputs.push(AccountMeta::new_readonly(session, false));
        let receipt = Instruction {
            program_id: PROGRAM,
            accounts: inputs,
            data,
        };
        Some(Self {
            vm,
            signer,
            session,
            price,
            register,
            receipt,
            payload: bytes(&obs["result"]["payload"]),
        })
    }

    fn submit(&mut self, label: &str, ix: Instruction) -> TransactionResult {
        let tx = Transaction::new_signed_with_payer(
            &[
                ComputeBudgetInstruction::set_compute_unit_limit(1_400_000),
                ix,
            ],
            Some(&self.signer.pubkey()),
            &[&self.signer],
            self.vm.latest_blockhash(),
        );
        let size = wincode::serialize(&tx).unwrap().len();
        assert!(size <= 1232);
        let result = self.vm.send_transaction(tx);
        if let Ok(meta) = &result {
            println!("{label}  {size} bytes  {} CU", meta.compute_units_consumed);
        }
        result
    }

    fn register(&mut self) {
        self.submit("register", self.register.clone()).unwrap();
        let account = self.vm.get_account(&self.session).unwrap();
        assert_eq!(account.owner, PROGRAM);
        assert_eq!(account.data, self.register.data[33..49]);
    }

    fn inline(&self) -> Instruction {
        let mut ix = self.receipt.clone();
        ix.data.extend_from_slice(&self.payload);
        ix
    }
}

#[test]
fn register_idempotent_and_immutable() {
    let mut case = Case::new();
    let mut bad = case.register.clone();
    bad.data[49] ^= 1;
    assert!(case.submit("bad proof", bad.clone()).is_err());
    assert!(case.vm.get_account(&case.session).is_none());
    // A third party can fund the PDA but cannot choose the times.
    case.vm.airdrop(&case.session, 1_000_000).unwrap();
    case.register();
    let old = case.vm.get_account(&case.session);
    case.submit("repeat", case.register.clone()).unwrap();
    assert!(case.submit("bad retry", bad).is_err());
    let mut conflict = case.register.clone();
    conflict.data[41..49].copy_from_slice(&1_800_086_398_000u64.to_be_bytes());
    assert!(case.submit("conflict", conflict).is_err());
    let mut readonly = case.register.clone();
    readonly.accounts[1].is_writable = false;
    assert!(case.submit("read-only session", readonly).is_err());
    let mut clock = case.vm.get_sysvar::<Clock>();
    clock.unix_timestamp = 1_800_086_399;
    case.vm.set_sysvar(&clock);
    assert!(case.submit("expired", case.register.clone()).is_err());
    assert_eq!(case.vm.get_account(&case.session), old);
}

#[test]
fn verify_each_transport_and_reject_replay() {
    for label in ["inline", "account", "reconstructed"] {
        let mut case = Case::new();
        case.register();
        let mut ix = case.receipt.clone();
        let payload = &case.payload;
        match label {
            "inline" => ix = case.inline(),
            "account" => {
                let mut data = vec![0; 70_000];
                data[65_536..65_600].copy_from_slice(payload);
                case.vm
                    .set_account(
                        SOURCE,
                        Account {
                            lamports: 1_000_000_000,
                            data,
                            owner: SYSTEM,
                            executable: false,
                            rent_epoch: 0,
                        },
                    )
                    .unwrap();
                ix.accounts.push(AccountMeta::new_readonly(SOURCE, false));
                ix.data[0] = 2;
                ix.data.extend_from_slice(&65_536u32.to_be_bytes());
                ix.data.extend_from_slice(&64u32.to_be_bytes());
                let mut bad = ix.clone();
                bad.data[433..437].fill(0xff);
                assert!(case.submit("bad offset", bad).is_err());
                let mut altered = ix.clone();
                altered.data[436] += 1;
                assert!(case.submit("shifted slice", altered).is_err());
            }
            _ => {
                ix.data[0] = 3;
                ix.data.extend_from_slice(&payload[16..32]);
                ix.data.extend_from_slice(&payload[56..64]);
            }
        }
        assert!(case.vm.get_account(&case.price).is_none());
        case.submit(label, ix.clone()).unwrap();
        let account = case.vm.get_account(&case.price).unwrap();
        assert_eq!(account.owner, PROGRAM);
        assert_eq!(&account.data[..8], &1_800_000_000_400u64.to_be_bytes());
        assert_eq!(&account.data[8..24], &400_000_100u128.to_be_bytes());
        assert_eq!(&account.data[24..], &1_800_000_000_000u64.to_be_bytes());
        let err = case.submit("replay", ix).unwrap_err();
        assert!(
            err.meta
                .logs
                .iter()
                .any(|l| l.ends_with("custom program error: 0xc")),
            "{err:?}"
        );
        assert_eq!(case.vm.get_account(&case.price), Some(account));
    }
}

#[test]
fn reject_invalid_session_and_receipt() {
    let mut case = Case::new();
    let ix = case.inline();
    assert!(case.submit("missing", ix.clone()).is_err());
    case.register();
    let session = case.vm.get_account(&case.session).unwrap();
    let mut wrong = ix.clone();
    wrong.accounts[3].pubkey = SOURCE;
    case.vm.set_account(SOURCE, session.clone()).unwrap();
    assert!(case.submit("address", wrong).is_err());
    for i in [1, 48, 49, 176, 177, 432, 433, 496] {
        let mut bad = ix.clone();
        bad.data[i] ^= 1;
        assert!(case.submit("tampered", bad).is_err());
    }
    for i in 0..4 {
        let mut bad = session.clone();
        match i {
            0 => bad.owner = SYSTEM,
            1 => bad.data.fill(0),
            2 => bad.data.push(0),
            _ => bad.data[7] ^= 1,
        }
        case.vm.set_account(case.session, bad).unwrap();
        assert!(case.submit("bad session", ix.clone()).is_err());
    }
    assert!(case.vm.get_account(&case.price).is_none());
}

#[test]
fn fail_closed_without_required_syscalls() {
    use agave_feature_set::{enable_big_mod_exp_syscall, enable_bls12_381_syscall};
    for disabled in [enable_big_mod_exp_syscall::ID, enable_bls12_381_syscall::ID] {
        let mut features = LiteSVM::mainnet_feature_set();
        features.activate(&enable_big_mod_exp_syscall::ID, 0);
        features.deactivate(&disabled);
        // Some loaders reject unknown syscalls at load time, others at first use.
        let Some(mut case) = Case::using(features, ELF) else {
            continue;
        };
        if disabled == enable_bls12_381_syscall::ID {
            assert!(case.submit("no BLS", case.register.clone()).is_err());
            assert!(case.vm.get_account(&case.session).is_none());
        } else {
            case.register();
            assert!(case.submit("no modexp", case.inline()).is_err());
            assert!(case.vm.get_account(&case.price).is_none());
        }
    }
}

#[test]
fn verification_only() {
    let mut case = Case::new();
    case.register();
    let mut ix = case.inline();
    ix.data[0] = 4;
    ix.accounts = vec![AccountMeta::new_readonly(case.session, false)];
    case.submit("verify only", ix.clone()).unwrap();
    ix.data[496] ^= 1;
    assert!(case.submit("bad payload", ix).is_err());
    assert!(case.vm.get_account(&case.price).is_none());
}

#[test]
fn dual_key_receipt_checks_the_sibling_before_writing() {
    let mut case = Case::with_elf("../target/sbpf-solana-solana/release/nanofetch_dual.so");
    let vector: Value = serde_json::from_str(include_str!(
        "../../../../tee/tests/vectors/dual-key-v1.json"
    ))
    .unwrap();
    let session = &vector["session"];
    let result = &vector["result"];
    let key = bytes(&session["keyHash"]);
    let address = Address::find_program_address(
        &[b"session", &bytes(&session["deploymentId"]), &key],
        &PROGRAM,
    )
    .0;
    case.session = address;
    case.register.accounts[1] = AccountMeta::new(address, false);
    case.register.data[1..33].copy_from_slice(&key);
    case.register.data[49..].copy_from_slice(include_bytes!("../../../testdata/dual/proof.bin"));
    case.register();
    let mut ix = case.receipt.clone();
    ix.accounts[3] = AccountMeta::new_readonly(address, false);
    ix.data.truncate(1);
    ix.data.extend(key);
    for field in ["startedAtMs", "observedAtMs"] {
        ix.data
            .extend(result[field].as_u64().unwrap().to_be_bytes());
    }
    ix.data.extend(bytes(&result["signature"]));
    ix.data.extend(bytes(&session["publicKey"]));
    ix.data.extend(bytes(&vector["leafMlDsa"]));
    ix.data.extend(bytes(&result["payload"]));
    let mut missing = ix.clone();
    missing.data.drain(433..465);
    assert!(case.submit("missing sibling", missing).is_err());
    let mut wrong = ix.clone();
    wrong.data[433] ^= 1;
    assert!(case.submit("wrong sibling", wrong).is_err());
    assert!(case.vm.get_account(&case.price).is_none());
    let mut read = ix.clone();
    read.data[0] = 4;
    read.accounts = vec![ix.accounts[3].clone()];
    case.submit("dual verify", read).unwrap();
    case.submit("dual inline", ix).unwrap();
}
