//! Read-only BLS comparison for keyset-v1. Only ML-DSA can advance the price.
use crate::{receipt, Config, Error, Observation, Price};
use soroban_sdk::{
    bytesn,
    crypto::bls12_381::{Bls12381G1Affine as G1, Bls12381G2Affine as G2},
    vec, Bytes, BytesN, Env,
};

fn unpack<const N: usize>(padded: &[u8], order: &[usize]) -> Result<[u8; N], Error> {
    let mut raw = [0u8; N];
    for (output, &index) in raw.as_chunks_mut::<48>().0.iter_mut().zip(order) {
        let start = index * 64;
        if padded[start..start + 16] != [0; 16] || padded[start + 16] & 0xe0 != 0 {
            return Err(Error::Encoding);
        }
        output.copy_from_slice(&padded[start + 16..start + 64]);
    }
    if raw == [0; N] {
        return Err(Error::Encoding);
    }
    Ok(raw)
}

pub fn verify(
    env: &Env,
    obs: Observation,
    pk: BytesN<256>,
    sig: BytesN<128>,
    sibling: BytesN<32>,
) -> Result<Price, Error> {
    let config = Config::load(env);
    let mut leaf = Bytes::from_slice(env, b"nanofetch:key:v1:bls12381-g1-min-sig-v1");
    leaf.append(pk.as_ref());
    if !config.keyset_v1
        || receipt::root(env, env.crypto().keccak256(&leaf).into(), sibling) != obs.key_hash
    {
        return Err(Error::Key);
    }
    let (price, digest) = receipt::message(env, &config, obs)?;
    let curve = env.crypto().bls12_381();
    let hash = curve.hash_to_g1(
        &digest,
        &Bytes::from_slice(env, b"BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_"),
    );
    let key = G2::from_array(env, &unpack(&pk.to_array(), &[1, 0, 3, 2])?);
    let signature = G1::from_array(env, &unpack(&sig.to_array(), &[0, 1])?);
    // Negative G2 generator, in CAP-0059 order.
    let neg = G2::from_bytes(bytesn!(env, 0x13e02b6052719f607dacd3a088274f65596bd0d09920b61ab5da61bbdc7f5049334cf11213945d57e5ac7d055d042b7e024aa2b2f08f0a91260805272dc51051c6e47ad4fa403b02b4510b647ae3d1770bac0326a805bbefd48056c8c121bdb813fa4d4a0ad8b1ce186ed5061789213d993923066dddaf1040bc3ff59f825c78df74f2d75467e25e0f55f8a00fa030ed0d1b3cc2c7027888be51d9ef691d77bcb679afda66c73f17f9ee3837a55024f78c71363275a75d75d86bab79f74782aa));
    if !curve.pairing_check(vec![env, signature, hash], vec![env, neg, key]) {
        return Err(Error::Signature);
    }
    Ok(price)
}
