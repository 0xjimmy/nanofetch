//! Price account for a feed with one unsigned 128-bit result.
//! All instruction integers use big-endian encoding.
#![allow(unexpected_cfgs)]
use solana_bn254::prelude::{
    alt_bn128_g1_addition_be, alt_bn128_g1_multiplication_be, alt_bn128_pairing_be,
};
use solana_program::{
    account_info::AccountInfo, clock::Clock, entrypoint, entrypoint::ProgramResult, hash::hashv,
    keccak, program_error::ProgramError, pubkey::Pubkey, sysvar::Sysvar,
};

entrypoint!(process_instruction);
const INVALID: ProgramError = ProgramError::InvalidInstructionData;
const BASE_FIELD: [u8; 32] = [
    48, 100, 78, 114, 225, 49, 160, 41, 184, 80, 69, 182, 129, 129, 88, 93, 151, 129, 106, 145,
    104, 113, 202, 141, 60, 32, 140, 22, 216, 124, 253, 71,
];
const ORDER: [u8; 32] = [
    48, 100, 78, 114, 225, 49, 160, 41, 184, 80, 69, 182, 129, 129, 88, 93, 40, 51, 232, 72, 121,
    185, 112, 145, 67, 225, 245, 147, 240, 0, 0, 1,
];
const KEY_SIZE: usize = 960;
// version, authority, key digest, policy, feed, six timing limits, event flag,
// generation, outstanding challenge, latest time, latest value.
pub const STATE_SIZE: usize = 242;
fn u64_at(data: &[u8], offset: usize) -> u64 {
    u64::from_be_bytes(data[offset..offset + 8].try_into().unwrap())
}
fn scalar(hash: &[u8]) -> [u8; 32] {
    let mut out = keccak::hashv(&[hash]).0;
    while out >= ORDER {
        let mut borrow = 0u16;
        for i in (0..32).rev() {
            let diff = 256 + out[i] as u16 - ORDER[i] as u16 - borrow;
            out[i] = diff as u8;
            borrow = 1 - (diff >> 8);
        }
    }
    out
}
fn pairing(pairs: &[u8]) -> ProgramResult {
    let result = alt_bn128_pairing_be(pairs).map_err(|_| INVALID)?;
    if result[..31] != [0; 31] || result[31] != 1 {
        return Err(INVALID);
    }
    Ok(())
}
fn verify(key: &[u8], proof: &[u8], digest: &[u8; 32]) -> ProgramResult {
    if proof
        .chunks_exact(32)
        .any(|coordinate| coordinate >= BASE_FIELD.as_slice())
    {
        return Err(INVALID);
    }
    if key.len() != KEY_SIZE || proof.len() != 384 {
        return Err(INVALID);
    }
    let commitment = &proof[256..320];
    let pok = &proof[320..];
    for point in [
        &proof[..64],
        &proof[64..192],
        &proof[192..256],
        commitment,
        pok,
    ] {
        if point.iter().all(|&v| v == 0) {
            return Err(INVALID);
        }
    }
    pairing(&[commitment, &key[576..704], pok, &key[448..576]].concat())?;
    let mut hi = [0u8; 32];
    hi[16..].copy_from_slice(&digest[..16]);
    let mut lo = [0u8; 32];
    lo[16..].copy_from_slice(&digest[16..]);
    let mut sum =
        alt_bn128_g1_addition_be(&[&key[704..768], commitment].concat()).map_err(|_| INVALID)?;
    for (base, input) in key[768..]
        .chunks_exact(64)
        .zip([hi, lo, scalar(commitment)])
    {
        let point =
            alt_bn128_g1_multiplication_be(&[base, &input].concat()).map_err(|_| INVALID)?;
        sum = alt_bn128_g1_addition_be(&[sum.as_slice(), point.as_slice()].concat())
            .map_err(|_| INVALID)?;
    }
    pairing(
        &[
            &proof[..256],
            &key[320..448],
            &key[..64],
            &key[64..192],
            sum.as_slice(),
            &key[192..320],
        ]
        .concat(),
    )
}
fn in_window(value: u64, now: u64, age: u64, skew: u64) -> bool {
    if value > now {
        value - now <= skew
    } else {
        now - value <= age
    }
}
fn consume(state: &mut [u8], key: &[u8], data: &[u8], now: u64) -> ProgramResult {
    if data.len() != 16 + 75 + 384
        || key.len() != KEY_SIZE
        || hashv(&[key]).as_ref() != &state[33..65]
    {
        return Err(INVALID);
    }
    let from = u64_at(data, 0);
    let until = u64_at(data, 8);
    let p = &data[16..91];
    let start = u64_at(p, 0);
    let obs = u64_at(p, 8);
    let source = u64_at(p, 17);
    let ca_start = u64_at(state, 129);
    let ca_end = u64_at(state, 137);
    let age = u64_at(state, 153);
    let skew = u64_at(state, 161);
    if start == 0
        || start > obs
        || obs - start > u64_at(state, 145)
        || from == 0
        || from > obs
        || obs > until
        || from > now
        || now > until
        || start < ca_start
        || now < ca_start
        || (ca_end != 0 && (obs >= ca_end || now >= ca_end))
        || !in_window(obs, now, age, skew)
        || p[16] != state[177]
        || p[57..59] != [0, 16]
        || p[25..57] == [0; 32]
        || p[25..57] != state[186..218]
    {
        return Err(INVALID);
    }
    let effective = if p[16] == 1 {
        let cap = u64_at(state, 169);
        let limit = if cap == 0 { age } else { age.min(cap) };
        if source == 0
            || !in_window(source, obs, limit, skew)
            || !in_window(source, now, limit, skew)
        {
            return Err(INVALID);
        }
        source
    } else {
        if source != 0 {
            return Err(INVALID);
        }
        obs
    };
    if effective <= u64_at(state, 218) {
        return Err(INVALID);
    }
    let result = hashv(&[b"nanofetch:result:v3", p]);
    let digest = hashv(&[
        b"nanofetch:stmt:v3",
        &state[65..97],
        &state[97..129],
        result.as_ref(),
        &data[..16],
    ]);
    verify(key, &data[91..], &digest.to_bytes())?;
    state[186..218].fill(0);
    state[218..226].copy_from_slice(&effective.to_be_bytes());
    state[226..].copy_from_slice(&p[59..]);
    Ok(())
}
pub fn process_instruction(
    program: &Pubkey,
    accounts: &[AccountInfo],
    instruction: &[u8],
) -> ProgramResult {
    let (op, data) = instruction.split_first().ok_or(INVALID)?;
    let [account, other] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if account.owner != program || !account.is_writable || account.key == other.key {
        return Err(ProgramError::InvalidAccountData);
    }
    let mut state = account.try_borrow_mut_data()?;
    if state.len() != STATE_SIZE {
        return Err(ProgramError::InvalidAccountData);
    }
    match op {
        // The state keypair and the authority sign initialization. The authority
        // supplies the verified compact key digest, unified policy, feed and limits.
        0 if data.len() == 145
            && other.is_signer
            && account.is_signer
            && state.iter().all(|&x| x == 0) =>
        {
            if data[144] > 1 || u64_at(data, 112) == 0 || u64_at(data, 120) == 0 {
                return Err(INVALID);
            }
            state[0] = 1;
            state[1..33].copy_from_slice(other.key.as_ref());
            state[33..178].copy_from_slice(data);
            Ok(())
        }
        1 if data.len() == 32
            && state[0] == 1
            && other.is_signer
            && other.key.as_ref() == &state[1..33] =>
        {
            let generation = u64_at(&state, 178)
                .checked_add(1)
                .ok_or(INVALID)?
                .to_be_bytes();
            let context = hashv(&[program.as_ref(), account.key.as_ref()]);
            let challenge = hashv(&[
                b"nanofetch:challenge:v3",
                context.as_ref(),
                &generation,
                data,
            ]);
            state[178..186].copy_from_slice(&generation);
            state[186..218].copy_from_slice(challenge.as_ref());
            Ok(())
        }
        2 if state[0] == 1 => {
            let now = u64::try_from(Clock::get()?.unix_timestamp)
                .map_err(|_| INVALID)?
                .checked_mul(1000)
                .ok_or(INVALID)?;
            consume(&mut state, &other.try_borrow_data()?, data, now)
        }
        _ => Err(INVALID),
    }
}
