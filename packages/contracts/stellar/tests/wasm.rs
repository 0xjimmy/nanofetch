//! Run after `stellar contract build` and `cd demo && bun install`.
use nanofetch_stellar::Price;
use soroban_sdk::{testutils::Ledger, xdr::FromXdr, Bytes, Env, IntoVal, Symbol, Val, Vec};
use std::process::Command;

#[test]
fn demo_on_wasm() {
    let env = Env::default();
    env.ledger().set_timestamp(1_800_000_059);
    let wasm = std::fs::read("target/wasm32v1-none/release/nanofetch_stellar.wasm").unwrap();
    let demo = Command::new("bun").arg("demo/offline.ts").output().unwrap();
    assert!(
        demo.status.success(),
        "{}",
        String::from_utf8_lossy(&demo.stderr)
    );
    let calls = Vec::<Vec<Val>>::from_xdr(&env, &Bytes::from_slice(&env, &demo.stdout)).unwrap();
    let id = env.register(wasm.as_slice(), calls.get(0).unwrap());
    let register = Symbol::new(&env, "register");
    let consume = Symbol::new(&env, "consume_price");
    let mut budget = env.cost_estimate().budget();
    let args = calls.get(1).unwrap();
    budget.reset_tracker();
    env.invoke_contract::<()>(&id, &register, args);
    println!(
        "Wasm register: {} CPU instructions, {} bytes",
        budget.cpu_instruction_cost(),
        budget.memory_bytes_cost()
    );
    for index in [2, 3] {
        let result = env.try_invoke_contract::<Price, soroban_sdk::Error>(
            &id,
            &consume,
            calls.get(index).unwrap(),
        );
        println!("negative case {index}: {result:?}");
        assert!(result.is_err());
    }
    let valid = calls.get(4).unwrap();
    for (index, length) in [(1, 1951), (2, 3310), (3, 31)] {
        let mut bad = valid.clone();
        bad.set(
            index,
            Bytes::from_slice(&env, &vec![0; length]).into_val(&env),
        );
        assert!(env
            .try_invoke_contract::<Price, soroban_sdk::Error>(&id, &consume, bad)
            .is_err());
    }
    budget.reset_tracker();
    let price = env.invoke_contract::<Price>(&id, &consume, valid.clone());
    println!(
        "Wasm consume_price: {} CPU instructions, {} bytes",
        budget.cpu_instruction_cost(),
        budget.memory_bytes_cost()
    );
    assert_eq!(price.price, 400000100);
    assert_eq!(price.observed_at_ms, 1_800_000_059_000);
    assert!(env
        .try_invoke_contract::<Price, soroban_sdk::Error>(&id, &consume, valid)
        .is_err());
}
