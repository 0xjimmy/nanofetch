use super::*;
use solana_program::{
    entrypoint::ProgramResult,
    program::{invoke, invoke_signed},
    rent::Rent,
};
use solana_system_interface::{instruction as system, program::ID as SYSTEM};

pub const PRICE_FEED: [u8; 32] =
    hex!("cfe36f42c2ca331bfea25b77eaa3962282b900e2e26ffc7ada8694175b3706fb");
const PRICE_LIMITS: Limits = Limits {
    observed_after_ms: Some(1_800_000_000_250),
    max_age_ms: 30_000,
    max_future_skew_ms: 1_000,
};

#[derive(Debug, PartialEq, Eq)]
pub struct Price {
    pub price: u128,
    pub trade_time_ms: u64,
}

impl Feed for Price {
    const ID: [u8; 32] = PRICE_FEED;
    const MAX_DURATION_MS: u64 = 10_000;
    type Encoded = [u8; 64];

    fn decode(bytes: &[u8]) -> Result<Self> {
        check(bytes.len() == 64, Error::Encoding)?;
        Ok(Self {
            price: u128::from_be_bytes(bytes[16..32].try_into().unwrap()),
            trade_time_ms: number(&bytes[56..]),
        })
    }
    fn encode(&self) -> Self::Encoded {
        let mut bytes = [0; 64];
        bytes[16..32].copy_from_slice(&self.price.to_be_bytes());
        bytes[56..].copy_from_slice(&self.trade_time_ms.to_be_bytes());
        bytes
    }
}

pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    check(program_id == &REGISTRY, Error::Account)?;
    if let (Some((4, body)), [session]) = (data.split_first(), accounts) {
        let offset = source_offset(body, 64)?;
        verify_live::<Price>(
            session,
            &body[..176],
            &body[176..offset],
            &body[offset..],
            PRICE_LIMITS,
        )?;
        return Ok(());
    }
    let [payer, target, system, ..] = accounts else {
        return Err(Error::Account.into());
    };
    check(
        payer.is_signer
            && payer.is_writable
            && !payer.executable
            && payer.owner == &SYSTEM
            && payer.data_is_empty()
            && target.is_writable
            && !target.is_signer
            && !target.executable
            && system.key == &SYSTEM
            && system.executable
            && !system.is_signer
            && !system.is_writable,
        Error::Account,
    )?;
    match data.split_first() {
        Some((0, body)) if accounts.len() == 3 => register(payer, target, body),
        Some((mode @ 1..=3, body)) => consume(accounts, *mode, body),
        _ => Err(Error::Encoding.into()),
    }
}

fn existing(target: &AccountInfo, len: usize) -> Result<bool> {
    if target.owner == &REGISTRY {
        check(
            target.data_len() == len && target.lamports() > 0,
            Error::Account,
        )?;
        Ok(true)
    } else {
        check(
            target.owner == &SYSTEM && target.data_is_empty(),
            Error::Account,
        )?;
        Ok(false)
    }
}

// A third party may have sent lamports to the PDA before initialization.
fn initialize<'a>(
    payer: &AccountInfo<'a>,
    target: &AccountInfo<'a>,
    len: usize,
    seeds: &[&[u8]],
) -> ProgramResult {
    let due = Rent::get()?
        .minimum_balance(len)
        .saturating_sub(target.lamports());
    if due != 0 {
        invoke(
            &system::transfer(payer.key, target.key, due),
            &[payer.clone(), target.clone()],
        )?;
    }
    invoke_signed(
        &system::allocate(target.key, len as u64),
        core::slice::from_ref(target),
        &[seeds],
    )?;
    invoke_signed(
        &system::assign(target.key, &REGISTRY),
        core::slice::from_ref(target),
        &[seeds],
    )
}

#[inline(never)]
fn register<'a>(payer: &AccountInfo<'a>, target: &AccountInfo<'a>, body: &[u8]) -> ProgramResult {
    check(body.len() == 624, Error::Encoding)?;
    let key = body[..32].try_into().unwrap();
    let times = &body[32..48];
    let (address, bump) = session_address(key);
    check(target.key == &address, Error::Account)?;
    let now = clock_ms()?;
    let id = session_id(key, times, now, now)?;
    let registered = existing(target, 16)?;
    if registered {
        check(&**target.try_borrow_data()? == times, Error::Conflict)?;
    }
    proof::verify(&id, &body[48..])?;
    if !registered {
        initialize(payer, target, 16, &[b"session", &DEPLOYMENT, key, &[bump]])?;
        target.try_borrow_mut_data()?.copy_from_slice(times);
    }
    Ok(())
}

fn source_offset(body: &[u8], source_bytes: usize) -> Result<usize> {
    let offset = body
        .len()
        .checked_sub(source_bytes)
        .ok_or(Error::Encoding)?;
    check(offset == 176 + KEY_BYTES, Error::Encoding)?;
    Ok(offset)
}

#[inline(never)]
fn consume(accounts: &[AccountInfo], mode: u8, body: &[u8]) -> ProgramResult {
    let [payer, state, _, session, sources @ ..] = accounts else {
        return Err(Error::Account.into());
    };
    let (address, bump) = Pubkey::find_program_address(&[b"price", &PRICE_FEED], &REGISTRY);
    check(state.key == &address, Error::Account)?;
    let initialized = existing(state, 32)?;
    let offset = source_offset(
        body,
        match mode {
            1 => 64,
            2 => 8,
            3 => 24,
            _ => return Err(Error::Encoding.into()),
        },
    )?;
    let (receipt, key, source) = (&body[..176], &body[176..offset], &body[offset..]);
    let verify =
        |payload: &[u8]| verify_live::<Price>(session, receipt, key, payload, PRICE_LIMITS);
    let verified = match (mode, sources) {
        (1, []) => verify(payload_slice(source, 0, source.len())?)?,
        (2, [account]) if source.len() == 8 => {
            check(
                !account.is_writable && !account.is_signer && !account.executable,
                Error::Account,
            )?;
            let offset = u32::from_be_bytes(source[..4].try_into().unwrap()) as usize;
            let len = u32::from_be_bytes(source[4..].try_into().unwrap()) as usize;
            verify(payload_slice(&account.try_borrow_data()?, offset, len)?)?
        }
        (3, []) if source.len() == 24 => {
            let fields = Price {
                price: u128::from_be_bytes(source[..16].try_into().unwrap()),
                trade_time_ms: number(&source[16..]),
            };
            verify(&fields.encode())?
        }
        _ => return Err(Error::Encoding.into()),
    };
    let last = if initialized {
        number(&state.try_borrow_data()?[..8])
    } else {
        0
    };
    check(verified.observed_at_ms > last, Error::Replay)?;
    if !initialized {
        initialize(payer, state, 32, &[b"price", &PRICE_FEED, &[bump]])?;
    }
    let mut output = state.try_borrow_mut_data()?;
    output[..8].copy_from_slice(&verified.observed_at_ms.to_be_bytes());
    output[8..24].copy_from_slice(&verified.values.price.to_be_bytes());
    output[24..].copy_from_slice(&verified.values.trade_time_ms.to_be_bytes());
    Ok(())
}
