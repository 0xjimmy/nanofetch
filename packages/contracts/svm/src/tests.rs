use super::*;
use hex_literal::hex;
use serde_json::Value;

const PROOF: &[u8; 576] = include_bytes!("../../testdata/proof.bin");
const NOW: u64 = 1_800_000_001_000;
const LIMITS: Limits = Limits {
    observed_after_ms: Some(NOW - 750),
    max_age_ms: 600,
    max_future_skew_ms: 400,
};

fn bytes(value: &Value) -> Vec<u8> {
    hex::decode(&value.as_str().unwrap()[2..]).unwrap()
}

struct Vector {
    key: [u8; 32],
    times: [u8; 16],
    pk: Vec<u8>,
    receipt: Vec<u8>,
    payload: Vec<u8>,
}

impl Vector {
    fn new() -> Self {
        let reg: Value =
            serde_json::from_str(include_str!("../../../../docs/examples/registration.json"))
                .unwrap();
        let obs: Value =
            serde_json::from_str(include_str!("../../../../docs/examples/observation.json"))
                .unwrap();
        let s = &reg["session"];
        let mut times = [0; 16];
        times[..8].copy_from_slice(&s["issuedAtMs"].as_u64().unwrap().to_be_bytes());
        times[8..].copy_from_slice(&s["expiresAtMs"].as_u64().unwrap().to_be_bytes());
        Self {
            key: bytes(&s["keyHash"]).try_into().unwrap(),
            times,
            pk: bytes(&s["publicKey"]),
            receipt: bytes(&obs["expected"]["receipt"]),
            payload: bytes(&obs["result"]["payload"]),
        }
    }

    fn run(&self, now: u64, limits: Limits) -> Result<Verified<Price>> {
        verify::<Price>(
            &self.times,
            &self.receipt,
            &self.pk,
            &self.payload,
            limits,
            now,
        )
    }
}

#[test]
fn check_proof_and_each_point() {
    let v = Vector::new();
    let id = session_id(&v.key, &v.times, NOW, NOW).unwrap();
    assert_eq!(
        id,
        hex!("8a80e0f94cd0d1e5abe278c8595ee5996b9708961e7f22a82bb4e40f2f5ec8b9")
    );
    proof::verify(&id, PROOF).unwrap();
    let mut swapped = id;
    swapped.rotate_left(16);
    assert!(proof::verify(&swapped, PROOF).is_err());
    assert!(proof::verify(&id, &PROOF[1..]).is_err());
    let mut proof = *PROOF;
    proof[96..288].copy_from_slice(&swap_g2(PROOF[96..288].try_into().unwrap()));
    assert!(proof::verify(&id, &proof).is_err());
    for (start, len) in [(0, 96), (96, 192), (288, 96), (384, 96), (480, 96)] {
        let mut p = *PROOF;
        p[start + len - 1] ^= 1;
        assert!(proof::verify(&id, &p).is_err());
        p[start..start + len].fill(0);
        p[start] = 0x40;
        assert!(proof::verify(&id, &p).is_err());
        p[start..start + 48].fill(0xff);
        assert!(proof::verify(&id, &p).is_err());
    }
    // Valid subgroup points still have to satisfy each independent equation.
    for start in [0, 480] {
        let mut p = *PROOF;
        p[start..start + 96].copy_from_slice(&PROOF[288..384]);
        assert_eq!(proof::verify(&id, &p), Err(Error::Pairing));
    }
}

#[test]
fn rfc9380_matches_blst() {
    let digest = hex!("c0f13e7cb0832d050eb7c673b6ef569afde1e5b40034d9d458420aa93543bb4f");
    for msg in [
        digest, [0; 32], [0xff; 32], [1; 32], [2; 32], [3; 32], [4; 32], [5; 32],
    ] {
        let mut p = blst::blst_p1::default();
        let mut expected = [0u8; 96];
        // SAFETY: blst reads msg and DST and writes a full G1 point into each output.
        unsafe {
            blst::blst_hash_to_g1(
                &mut p,
                msg.as_ptr(),
                msg.len(),
                message::DST.as_ptr(),
                message::DST.len(),
                core::ptr::null(),
                0,
            );
            blst::blst_p1_serialize(expected.as_mut_ptr(), &p);
        }
        assert_eq!(message::hash_to_g1(&msg).unwrap(), expected);
    }
}

#[test]
fn price_and_time_boundaries() {
    let v = Vector::new();
    assert_eq!(
        v.run(NOW, LIMITS).unwrap(),
        Verified {
            values: Price {
                price: 400000100,
                trade_time_ms: NOW - 1000
            },
            observed_at_ms: NOW - 600
        }
    );
    assert!(v.run(NOW - 1000, LIMITS).is_ok());
    for now in [NOW + 1, NOW - 1001] {
        assert_eq!(v.run(now, LIMITS), Err(Error::Freshness));
    }
    assert_eq!(
        v.run(
            NOW,
            Limits {
                observed_after_ms: Some(NOW - 600),
                ..LIMITS
            }
        ),
        Err(Error::Freshness)
    );
    let mut bad = v;
    for (start, end) in [
        (NOW - 2001, NOW),
        (NOW, NOW - 1),
        (NOW - 1000, NOW + 9001),
        (NOW, number(&bad.times[8..])),
    ] {
        bad.receipt[32..40].copy_from_slice(&start.to_be_bytes());
        bad.receipt[40..48].copy_from_slice(&end.to_be_bytes());
        assert_eq!(bad.run(NOW, LIMITS), Err(Error::Lifetime));
    }
}

#[test]
fn wrong_payload_key_or_signature() {
    let mut v = Vector::new();
    for i in [0, 15, 32, 55, 31, 63] {
        v.payload[i] ^= 1;
        assert!(v.run(NOW, LIMITS).is_err());
        v.payload[i] ^= 1;
    }
    for i in [0, 39, 47, 48, 64, 112, 175] {
        v.receipt[i] ^= 1;
        assert!(v.run(NOW, LIMITS).is_err());
        v.receipt[i] ^= 1;
    }
    for i in [0, 64, 128, 192, 255] {
        v.pk[i] ^= 1;
        assert_eq!(v.run(NOW, LIMITS), Err(Error::Key));
        let key = keccak(&v.pk).unwrap();
        v.receipt[..32].copy_from_slice(&key);
        assert!(v.run(NOW, LIMITS).is_err());
        v.receipt[..32].copy_from_slice(&v.key);
        v.pk[i] ^= 1;
    }
    // (0,2) lies on G1 but is outside the prime-order subgroup.
    v.receipt[48..].fill(0);
    v.receipt[175] = 2;
    assert_eq!(v.run(NOW, LIMITS), Err(Error::Curve));
    v.receipt[175] = 0;
    assert_eq!(v.run(NOW, LIMITS), Err(Error::Curve));
    v.payload = keccak(&v.payload).unwrap().to_vec();
    assert_eq!(v.run(NOW, LIMITS), Err(Error::Encoding));
}

#[test]
fn clock_lifetime_and_revocation() {
    assert_eq!(to_ms(1_800_000_001), Ok(NOW));
    for s in [-1, 0, i64::MAX, 9_007_199_254_741] {
        assert!(to_ms(s).is_err());
    }
    let v = Vector::new();
    let issued = number(&v.times[..8]);
    for now in [issued - 1, number(&v.times[8..])] {
        assert!(session_id(&v.key, &v.times, now, now).is_err());
    }
    for expires in [issued, issued + 999, issued + 86_401_000, MAX_MS + 1] {
        let mut times = v.times;
        times[8..].copy_from_slice(&expires.to_be_bytes());
        assert!(session_id(&v.key, &times, issued, issued).is_err());
    }
    let policy = Trust {
        revoked_at: Some(NOW + 1),
        revoked_keys: &[([1; 32], NOW)],
        ..TRUST
    };
    assert!(policy.check(&[1; 32], issued, NOW - 1).is_ok());
    assert!(policy.check(&[1; 32], issued, NOW).is_err());
    assert!(policy.check(&v.key, issued, NOW).is_ok());
    assert!(policy.check(&v.key, issued, NOW + 1).is_err());
    assert!(TRUST.check(&v.key, TRUST.from - 1, NOW).is_err());
    assert!(TRUST.check(&v.key, issued, TRUST.until).is_err());
}

#[test]
fn slice_bounds() {
    let bytes = vec![1; MAX_PAYLOAD + 1];
    assert_eq!(payload_slice(&bytes, 1, MAX_PAYLOAD).unwrap(), &bytes[1..]);
    for (start, len) in [
        (0, 0),
        (0, MAX_PAYLOAD + 1),
        (2, MAX_PAYLOAD),
        (usize::MAX, 64),
    ] {
        assert_eq!(payload_slice(&bytes, start, len), Err(Error::Encoding));
    }
}

#[test]
fn signed_account_at_payload_cap() {
    // A fixed ABI array of 2,048 bytes32 words. Exercise the reusable verifier
    // independently of the price consumer and its small, fixed tuple.
    struct Words(Vec<u8>);
    impl Feed for Words {
        const ID: [u8; 32] = [9; 32];
        const MAX_DURATION_MS: u64 = 10_000;
        type Encoded = Vec<u8>;
        fn decode(payload: &[u8]) -> Result<Self> {
            check(payload.len() == MAX_PAYLOAD, Error::Encoding)?;
            Ok(Self(payload.to_vec()))
        }
        fn encode(&self) -> Self::Encoded {
            self.0.clone()
        }
    }
    fn pad(point: &[u8]) -> Vec<u8> {
        let mut result = Vec::new();
        for field in point.chunks_exact(48) {
            result.extend_from_slice(&[0; 16]);
            result.extend_from_slice(field);
        }
        result
    }

    let v = Vector::new();
    let sk = blst::min_sig::SecretKey::key_gen(&[42; 32], &[]).unwrap();
    let pk = pad(&swap_g2(sk.sk_to_pk().serialize()));
    let key = keccak(&pk).unwrap();
    let id = session_id(&key, &v.times, NOW, NOW).unwrap();
    let mut account = vec![0; MAX_PAYLOAD + 3];
    account[3..].fill(0x55);
    let payload = payload_slice(&account, 3, MAX_PAYLOAD).unwrap();
    let times = &v.receipt[32..48];
    let digest = sha(&[
        b"nanofetch:receipt:v1",
        &id,
        &Words::ID,
        times,
        &keccak(payload).unwrap(),
    ])
    .unwrap();
    let sig = pad(&sk.sign(&digest, message::DST, &[]).serialize());
    let receipt = [&key[..], times, &sig].concat();
    let verify_words = |p: &[u8]| verify::<Words>(&v.times, &receipt, &pk, p, LIMITS, NOW);
    assert_eq!(verify_words(payload).unwrap().values.0, payload);
    assert!(verify_words(&account[2..]).is_err());
    assert!(verify_words(&account[..MAX_PAYLOAD]).is_err());
}

#[test]
fn signer_and_executable_constraints_precede_clock_and_cpi() {
    let v = Vector::new();
    let system_id = Pubkey::default();
    let payer_key = Pubkey::new_unique();
    let pda = session_address(&v.key).0;
    let (mut a, mut b, mut c) = (1, 0, 1);
    let payer = AccountInfo::new(
        &payer_key,
        true,
        true,
        &mut a,
        &mut [],
        &system_id,
        false,
        0,
    );
    let target = AccountInfo::new(&pda, false, true, &mut b, &mut [], &system_id, false, 0);
    let system = AccountInfo::new(
        &system_id,
        false,
        false,
        &mut c,
        &mut [],
        &system_id,
        true,
        0,
    );
    for i in 0..9 {
        let mut accounts = [payer.clone(), target.clone(), system.clone()];
        match i {
            0 => accounts[0].is_signer = false,
            1 => accounts[0].is_writable = false,
            2 => accounts[0].executable = true,
            3 => accounts[1].is_signer = true,
            4 => accounts[1].is_writable = false,
            5 => accounts[1].executable = true,
            6 => accounts[2].executable = false,
            7 => accounts[2].is_writable = true,
            _ => accounts[2].is_signer = true,
        }
        assert_eq!(
            process_instruction(&REGISTRY, &accounts, &[]),
            Err(Error::Account.into())
        );
    }
}

#[test]
fn reject_wrong_feed_lengths_and_base_field_overflow() {
    struct OtherPrice(Price);
    impl Feed for OtherPrice {
        const ID: [u8; 32] = [8; 32];
        const MAX_DURATION_MS: u64 = Price::MAX_DURATION_MS;
        type Encoded = [u8; 64];
        fn decode(payload: &[u8]) -> Result<Self> {
            Price::decode(payload).map(Self)
        }
        fn encode(&self) -> Self::Encoded {
            self.0.encode()
        }
    }
    let v = Vector::new();
    assert!(matches!(
        verify::<OtherPrice>(&v.times, &v.receipt, &v.pk, &v.payload, LIMITS, NOW),
        Err(Error::Pairing)
    ));
    for (times, receipt, pk, payload) in [
        (&v.times[1..], &v.receipt[..], &v.pk[..], &v.payload[..]),
        (&v.times[..], &v.receipt[1..], &v.pk[..], &v.payload[..]),
        (&v.times[..], &v.receipt[..], &v.pk[1..], &v.payload[..]),
        (&v.times[..], &v.receipt[..], &v.pk[..], &v.payload[1..]),
    ] {
        assert_eq!(
            verify::<Price>(times, receipt, pk, payload, LIMITS, NOW),
            Err(Error::Encoding)
        );
    }
    let p=hex!("1a0111ea397fe69a4b1ba7b6434bacd764774b84f38512bf6730d2a0f6b0f6241eabfffeb153ffffb9feffffffffaaab");
    let mut pk = v.pk.clone();
    for start in [16, 80, 144, 208] {
        pk[start..start + 48].copy_from_slice(&p);
        assert_eq!(
            signature(&[0; 32], &v.receipt[48..], &pk),
            Err(Error::Curve)
        );
        pk.copy_from_slice(&v.pk);
    }
    let mut sig = v.receipt[48..].to_vec();
    for start in [16, 80] {
        sig[start..start + 48].copy_from_slice(&p);
        assert_eq!(signature(&[0; 32], &sig, &pk), Err(Error::Curve));
        sig.copy_from_slice(&v.receipt[48..]);
    }
}
