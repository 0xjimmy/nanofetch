use super::{check, curve::*, Error, Result};
#[cfg(nanofetch_release_pins)]
use super::{VK, VK_HASH};
use ark_bls12_381::Fr;
use ark_ff::{BigInteger, PrimeField};

#[cfg(all(not(nanofetch_release_pins), any(test, feature = "test-pins")))]
const VK: &[u8; 1440] = include_bytes!("../../testdata/compact.key");
#[cfg(all(not(nanofetch_release_pins), any(test, feature = "test-pins")))]
const VK_HASH: [u8; 32] =
    hex_literal::hex!("1b84aa9826f63a505fadfa2dc8c1b5c810272719fa3e0a27eab50dd1a6db64a3");

fn g2(i: usize) -> G2 {
    let start = 96 + 192 * i;
    swap_g2(VK[start..start + 192].try_into().unwrap())
}

#[inline(never)]
fn linear_combination(id: &[u8; 32], commit: &G1) -> Result<G1> {
    let mut scalars = [[0u8; 32]; 3];
    scalars[0][16..].copy_from_slice(&id[..16]);
    scalars[1][16..].copy_from_slice(&id[16..]);
    let challenge = Fr::from_be_bytes_mod_order(&keccak(commit)?);
    scalars[2].copy_from_slice(&challenge.into_bigint().to_bytes_be());

    let mut sum = add(VK[1056..1152].try_into().unwrap(), commit)?;
    for (s, k) in scalars.iter().zip(VK[1152..].chunks_exact(96)) {
        sum = add(&sum, &mul(s, k.try_into().unwrap())?)?;
    }
    Ok(sum)
}

#[inline(never)]
pub fn verify(id: &[u8; 32], proof: &[u8]) -> Result<()> {
    check(proof.len() == 576, Error::Encoding)?;
    check(sha(&[VK])? == VK_HASH, Error::Key)?;
    let commit = proof[384..480].try_into().unwrap();
    let pok = proof[480..].try_into().unwrap();
    // Check the commitment and its proof of knowledge before using unchecked addition.
    pairing(&[commit, pok], &[g2(4), g2(3)])?;
    let l = linear_combination(id, &commit)?;
    let ar = proof[..96].try_into().unwrap();
    // gnark writes Bs in c1,c0 order. Only the verification key needs a swap.
    let bs = proof[96..288].try_into().unwrap();
    let krs = proof[288..384].try_into().unwrap();
    let alpha = VK[..96].try_into().unwrap();
    pairing(&[ar, krs, alpha, l], &[bs, g2(2), g2(0), g2(1)])
}
