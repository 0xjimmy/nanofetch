//! SIMD-0388 in big-endian mode. G2 uses c1 first. A GT identity ends in 01.
use super::{check, Error, Result};

pub type G1 = [u8; 96];
pub type G2 = [u8; 192];

#[cfg(not(target_os = "solana"))]
mod backend {
    use super::*;
    use solana_bls12_381_syscall::{Endianness::BE, Version::V0, *};

    pub fn add(a: &G1, b: &G1) -> Result<G1> {
        bls12_381_g1_addition_unchecked(V0, &PodG1Point(*a), &PodG1Point(*b), BE)
            .map(|p| p.0)
            .ok_or(Error::Curve)
    }

    pub fn mul(s: &[u8; 32], p: &G1) -> Result<G1> {
        bls12_381_g1_multiplication(V0, &PodG1Point(*p), &PodScalar(*s), BE)
            .map(|p| p.0)
            .ok_or(Error::Curve)
    }

    pub fn pair<const N: usize>(a: &[G1; N], b: &[G2; N]) -> Result<[u8; 576]> {
        bls12_381_pairing_map(V0, &a.map(PodG1Point), &b.map(PodG2Point), BE)
            .map(|gt| gt.0)
            .ok_or(Error::Curve)
    }

    pub fn sha(parts: &[&[u8]]) -> Result<[u8; 32]> {
        Ok(solana_program::hash::hashv(parts).to_bytes())
    }

    pub fn keccak(data: &[u8]) -> Result<[u8; 32]> {
        Ok(solana_program::keccak::hash(data).to_bytes())
    }
}

#[cfg(target_os = "solana")]
mod backend {
    use super::*;
    use solana_define_syscall::{curve_constants::*, definitions::*};

    pub fn add(a: &G1, b: &G1) -> Result<G1> {
        let mut out = [0; 96];
        // SAFETY: The buffers hold two uncompressed G1 inputs and a distinct G1 output.
        let status = unsafe {
            sol_curve_group_op(
                BLS12_381_G1_BE,
                GROUP_OP_ADD,
                a.as_ptr(),
                b.as_ptr(),
                out.as_mut_ptr(),
            )
        };
        check(status == 0, Error::Curve)?;
        Ok(out)
    }

    pub fn mul(s: &[u8; 32], p: &G1) -> Result<G1> {
        let mut out = [0; 96];
        // SAFETY: Scalar first, followed by the uncompressed G1 input and a distinct output.
        let status = unsafe {
            sol_curve_group_op(
                BLS12_381_G1_BE,
                GROUP_OP_MUL,
                s.as_ptr(),
                p.as_ptr(),
                out.as_mut_ptr(),
            )
        };
        check(status == 0, Error::Curve)?;
        Ok(out)
    }

    pub fn pair<const N: usize>(a: &[G1; N], b: &[G2; N]) -> Result<[u8; 576]> {
        let mut gt = [0; 576];
        // SAFETY: Each contiguous array contains N points. The GT output holds 12 Fp elements.
        let status = unsafe {
            sol_curve_pairing_map(
                BLS12_381_BE,
                N as u64,
                a.as_ptr().cast(),
                b.as_ptr().cast(),
                gt.as_mut_ptr(),
            )
        };
        check(status == 0, Error::Curve)?;
        Ok(gt)
    }

    pub fn sha(parts: &[&[u8]]) -> Result<[u8; 32]> {
        let mut digest = [0; 32];
        // SAFETY: Pass a live slice of slice descriptors and a disjoint SHA-256 output.
        let status = unsafe {
            sol_sha256(
                parts.as_ptr().cast(),
                parts.len() as u64,
                digest.as_mut_ptr(),
            )
        };
        check(status == 0, Error::Hash)?;
        Ok(digest)
    }

    pub fn keccak(data: &[u8]) -> Result<[u8; 32]> {
        let mut digest = [0; 32];
        // SAFETY: One live slice descriptor and a disjoint Keccak-256 output.
        let status = unsafe { sol_keccak256([data].as_ptr().cast(), 1, digest.as_mut_ptr()) };
        check(status == 0, Error::Hash)?;
        Ok(digest)
    }
}

pub use backend::{add, keccak, mul, sha};

/// Reject flags (including infinity) and out-of-range fields before the syscall.
/// The pairing syscall checks the curve and subgroup for every input.
pub fn finite(point: &[u8]) -> Result<()> {
    let p = hex_literal::hex!("1a0111ea397fe69a4b1ba7b6434bacd764774b84f38512bf6730d2a0f6b0f6241eabfffeb153ffffb9feffffffffaaab");
    check(
        point.chunks_exact(48).all(|v| v < p.as_slice()) && point.iter().any(|&v| v != 0),
        Error::Curve,
    )
}

#[inline(never)]
pub fn pairing<const N: usize>(a: &[G1; N], b: &[G2; N]) -> Result<()> {
    for p in a {
        finite(p)?;
    }
    for p in b {
        finite(p)?;
    }
    let mut one = [0; 576];
    one[575] = 1;
    check(backend::pair(a, b)? == one, Error::Pairing)
}

pub fn swap_g2(mut p: G2) -> G2 {
    for component in p.chunks_exact_mut(96) {
        let (c0, c1) = component.split_at_mut(48);
        c0.swap_with_slice(c1);
    }
    p
}
