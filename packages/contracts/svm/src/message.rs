//! RFC 9380 section 8.8.1. Use zkcrypto XMD and arkworks WB parameters.
//! Use SIMD-0529 for the expensive powers and SIMD-0388 for cofactor clearing.
use super::{
    check,
    curve::{add, G1},
    Error, Result,
};
use ark_bls12_381::{g1::Config, Fq};
use ark_ec::{
    hashing::curve_maps::{swu::SWUConfig, wb::WBConfig},
    short_weierstrass::SWCurveConfig,
};
use ark_ff::{BigInt, BigInteger, Field, One, PrimeField, Zero};
use bls12_381::hash_to_curve::{ExpandMessageState, ExpandMsgXmd, InitExpandMessage};
use hex_literal::hex;

pub const DST: &[u8] = b"BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_";
type Iso = <Config as WBConfig>::IsogenousCurve;

// Little-endian p, p - 2 and (p + 1) / 4.
const MODULUS: [u8; 48] = hex!("abaafffffffffeb9ffff53b1feffab1e24f6b0f6a0d23067bf1285f3844b7764d7ac4b43b6a71b4b9ae67f39ea11011a");
const INV: [u8; 48] = hex!("a9aafffffffffeb9ffff53b1feffab1e24f6b0f6a0d23067bf1285f3844b7764d7ac4b43b6a71b4b9ae67f39ea11011a");
const SQRT: [u8; 48] = hex!("abeaffffffbf7feeffff54acffffaa07893dac3da834ccd9af44e13ce1d21dd935ebd290ede9c692a6f95f8e7a448006");

#[inline(never)]
fn pow(n: Fq, exp: &[u8; 48]) -> Result<Fq> {
    mod_exp(&n.into_bigint().to_bytes_le(), exp)
}

#[inline(never)]
fn mod_exp(base: &[u8], exp: &[u8]) -> Result<Fq> {
    #[cfg(not(target_os = "solana"))]
    let bytes = solana_big_mod_exp::big_mod_exp(base, exp, &MODULUS).ok_or(Error::Hash)?;
    #[cfg(target_os = "solana")]
    let bytes = {
        let params = solana_big_mod_exp::BigModExpParams {
            base: base.as_ptr() as u64,
            base_len: base.len() as u64,
            exponent: exp.as_ptr() as u64,
            exponent_len: exp.len() as u64,
            modulus: MODULUS.as_ptr() as u64,
            modulus_len: MODULUS.len() as u64,
        };
        let mut bytes = [0u8; 48];
        // SAFETY: All input lengths match the slices. The output has the modulus length.
        let status = unsafe {
            solana_define_syscall::definitions::sol_big_mod_exp(
                (&params as *const solana_big_mod_exp::BigModExpParams).cast(),
                bytes.as_mut_ptr(),
            )
        };
        check(status == 0, Error::Hash)?;
        bytes
    };
    let limbs =
        core::array::from_fn(|i| u64::from_le_bytes(bytes[i * 8..i * 8 + 8].try_into().unwrap()));
    Fq::from_bigint(BigInt(limbs)).ok_or(Error::Hash)
}

fn inverse(x: Fq) -> Result<Fq> {
    let inv = pow(x, &INV)?;
    check(x * inv == Fq::one(), Error::Hash)?;
    Ok(inv)
}

// Affine form of arkworks SWUMap. Check the square directly because p = 3 mod 4.
#[inline(never)]
fn swu(u: Fq) -> Result<(Fq, Fq)> {
    let (a, b, z) = (Iso::COEFF_A, Iso::COEFF_B, Iso::ZETA);
    let t = z * u.square();
    let d = t.square() + t;
    let x1 = b * (d + Fq::one()) * inverse(a * if d.is_zero() { z } else { -d })?;
    let x2 = x1 * t;
    let g = |x: Fq| (x.square() + a) * x + b;
    // Evaluate both candidates so the compute budget covers either branch.
    let (g1, g2) = (g(x1), g(x2));
    let (y1, y2) = (pow(g1, &SQRT)?, pow(g2, &SQRT)?);
    let (x, mut y, gx) = if y1.square() == g1 {
        (x1, y1, g1)
    } else {
        (x2, y2, g2)
    };
    check(y.square() == gx, Error::Hash)?;
    if y.into_bigint().is_odd() != u.into_bigint().is_odd() {
        y = -y;
    }
    Ok((x, y))
}

#[inline(never)]
fn polynomial(coefficients: &[Fq], x: Fq) -> Fq {
    coefficients
        .iter()
        .rev()
        .fold(Fq::zero(), |acc, c| acc * x + c)
}

#[inline(never)]
fn map(u: Fq) -> Result<G1> {
    let (x, y) = swu(u)?;
    let iso = Config::ISOGENY_MAP;
    let dx = polynomial(iso.x_map_denominator, x);
    let dy = polynomial(iso.y_map_denominator, x);
    if dx.is_zero() || dy.is_zero() {
        // The kernel of the isogeny maps to the identity.
        let mut identity = [0; 96];
        identity[0] = 0x40;
        return Ok(identity);
    }
    let inv = inverse(dx * dy)?;
    let px = polynomial(iso.x_map_numerator, x) * dy * inv;
    let py = polynomial(iso.y_map_numerator, x) * y * dx * inv;
    let mut p = [0; 96];
    p[..48].copy_from_slice(&px.into_bigint().to_bytes_be());
    p[48..].copy_from_slice(&py.into_bigint().to_bytes_be());
    Ok(p)
}

#[inline(never)]
pub fn hash_to_g1(message: &[u8; 32]) -> Result<G1> {
    let mut xmd = ExpandMsgXmd::<sha2::Sha256>::init_expand(message, DST, 128);
    let mut field = || {
        let mut uniform = [0; 64];
        check(xmd.read_into(&mut uniform) == 64, Error::Hash)?;
        // RFC 9380 uses big-endian OS2IP. SIMD-0529 reduces little-endian
        // integers with exponent one, avoiding byte-wise field multiplication.
        uniform.reverse();
        mod_exp(&uniform, &[1])
    };
    let (a, b) = (field()?, field()?);
    let sum = add(&map(a)?, &map(b)?)?;
    // Scalar multiplication requires subgroup inputs. Use curve additions until
    // the sum has been multiplied by h_eff = 1 - x. Pairing checks the subgroup.
    const H_EFF: u64 = 0xd201000000010001;
    let mut point = sum;
    for bit in (0..63).rev() {
        point = add(&point, &point)?;
        if (H_EFF >> bit) & 1 != 0 {
            point = add(&point, &sum)?;
        }
    }
    Ok(point)
}

// The program fixes the key binding at build time.
pub fn key_hash(key: &[u8]) -> Result<[u8; 32]> {
    check(key.len() == super::KEY_BYTES, Error::Encoding)?;
    if key.len() == 256 {
        return super::keccak(key);
    }
    check(key.len() == 288, Error::Encoding)?;
    let (public, sibling) = key.split_at(256);
    let leaf = solana_program::keccak::hashv(&[b"nanofetch:key:v1:bls12381-g1-min-sig-v1", public]);
    Ok(solana_program::keccak::hashv(&[b"nanofetch:keyset:v1", leaf.as_ref(), sibling]).to_bytes())
}
