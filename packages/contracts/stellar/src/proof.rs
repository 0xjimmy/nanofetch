//! gnark MarshalSolidity with one private Pedersen commitment.
use crate::Error;
use soroban_sdk::{
    crypto::bls12_381::{Bls12381Fr as Fr, Bls12381G1Affine as G1, Bls12381G2Affine as G2},
    vec, BytesN, Env, U256,
};

// The host checks field encodings, curves and subgroups in MSM and pairing.
// NanoFetch also excludes infinity, including the host's flagged encoding.
fn finite(point: &[u8]) -> Result<(), Error> {
    if point[0] & 0xe0 != 0 || point.iter().all(|&byte| byte == 0) {
        return Err(Error::InvalidProof);
    }
    Ok(())
}

fn g1(env: &Env, point: &[u8]) -> Result<G1, Error> {
    finite(point)?;
    Ok(G1::from_array(env, point.try_into().unwrap()))
}

fn key_g2(env: &Env, key: &[u8; 1440], index: usize) -> Result<G2, Error> {
    let start = 96 + index * 192;
    let mut point: [u8; 192] = key[start..start + 192].try_into().unwrap();
    // Only compact.key uses c0 first. Both gnark B and CAP-0059 use c1 first.
    for component in point.as_chunks_mut::<96>().0 {
        let (c0, c1) = component.split_at_mut(48);
        c0.swap_with_slice(c1);
    }
    finite(&point)?;
    Ok(G2::from_array(env, &point))
}

pub fn verify(
    env: &Env,
    vk: &BytesN<1440>,
    id: &BytesN<32>,
    proof: &BytesN<576>,
) -> Result<(), Error> {
    let key = vk.to_array();
    let raw = proof.to_array();
    let g2 = |i| key_g2(env, &key, i);
    let curve = env.crypto().bls12_381();
    let commitment = g1(env, &raw[384..480])?;
    let pok = g1(env, &raw[480..])?;
    if !curve.pairing_check(
        vec![env, commitment.clone(), pok],
        vec![env, g2(4)?, g2(3)?],
    ) {
        return Err(Error::InvalidProof);
    }

    let id = id.to_array();
    let limb = |bytes: &[u8]| {
        Fr::from_u256(U256::from_u128(
            env,
            u128::from_be_bytes(bytes.try_into().unwrap()),
        ))
    };
    // Fr::from_bytes reduces the full big-endian Keccak digest modulo r.
    let challenge = Fr::from_bytes(
        env.crypto()
            .keccak256(commitment.as_bytes().as_ref())
            .into(),
    );
    let k = |i: usize| g1(env, &key[1056 + i * 96..1152 + i * 96]);
    let sum = curve.g1_msm(
        vec![env, k(0)?, k(1)?, k(2)?, k(3)?],
        vec![
            env,
            Fr::from_u256(U256::from_u32(env, 1)),
            limb(&id[..16]),
            limb(&id[16..]),
            challenge,
        ],
    );
    let public = curve.g1_add(&sum, &commitment);
    finite(&public.to_array())?;
    finite(&raw[96..288])?;
    let b = G2::from_array(env, raw[96..288].try_into().unwrap());
    if !curve.pairing_check(
        vec![
            env,
            g1(env, &raw[..96])?,
            g1(env, &raw[288..384])?,
            g1(env, &key[..96])?,
            public,
        ],
        vec![env, b, g2(2)?, g2(0)?, g2(1)?],
    ) {
        return Err(Error::InvalidProof);
    }
    Ok(())
}
