extern crate std;

use super::*;
use hex_literal::hex;
use ml_dsa::{Keypair, MlDsa65, SigningKey};
use sha2::{Digest, Sha256};
use sha3::Keccak256;
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    Address, Bytes,
};

const DEPLOYMENT: [u8; 32] =
    hex!("4333ef9a2b793716584c8c83792a68983fd791aab1973d5b3de64a8b1f09a880");
const FEED: [u8; 32] = hex!("cfe36f42c2ca331bfea25b77eaa3962282b900e2e26ffc7ada8694175b3706fb");
const KEY: [u8; 32] = hex!("f2f8a5fd775bda2a3dcb96294d5c08cf328b52a69d1930d8c8a6e061af29ccfc");
const VK: &[u8; 1440] = include_bytes!("../../testdata/compact.key");
const PROOF: &[u8; 576] = include_bytes!("../../testdata/proof.bin");
const SESSIONS: &[u8; 3168] = include_bytes!("../testdata/sessions.bin");
const SIBLINGS: &[u8; 64] = include_bytes!("../testdata/siblings.bin");
const DOMAIN: &[u8] = b"nanofetch:receipt:v1";
const ISSUED: u64 = 1_799_999_999_000;
const NOW: u64 = ISSUED + 60_000;
const SESSION: Session = Session {
    issued_at_ms: ISSUED,
    expires_at_ms: ISSUED + 86_400_000,
};

fn setup<'a>(env: &'a Env, keyset: bool, vk: &[u8]) -> NanoFetchClient<'a> {
    env.ledger().set_timestamp(NOW / 1000);
    let config = Config {
        deployment_id: BytesN::from_array(env, &DEPLOYMENT),
        feed_id: BytesN::from_array(env, &FEED),
        revoker: Address::generate(env),
        keyset_v1: keyset,
        max_ttl_seconds: 86400,
        trusted_from_ms: ISSUED,
        trusted_until_ms: SESSION.expires_at_ms + 1,
        max_request_duration_ms: 10_000,
        max_age_ms: 30_000,
        max_future_skew_ms: 1_000,
    };
    let verifier = BytesN::<1440>::from_array(env, vk.try_into().unwrap());
    let address = env.register(NanoFetch, (config, verifier));
    NanoFetchClient::new(env, &address)
}

fn report(env: &Env, name: &str) {
    let budget = env.cost_estimate().budget();
    std::println!(
        "{name}: {} CPU instructions, {} bytes",
        budget.cpu_instruction_cost(),
        budget.memory_bytes_cost()
    );
}

#[test]
fn shared_registration() {
    let env = Env::default();
    let client = setup(&env, true, VK);
    let key = BytesN::from_array(&env, &KEY);
    let proof = BytesN::from_array(&env, PROOF);
    env.cost_estimate().budget().reset_tracker();
    client.register(&key, &SESSION, &proof);
    report(&env, "register (shared)");
    assert_eq!(client.session(&key), Some(SESSION));
    client.register(&key, &SESSION, &proof);
    let conflict = Session {
        expires_at_ms: SESSION.expires_at_ms - 1000,
        ..SESSION
    };
    assert_eq!(
        client.try_register(&key, &conflict, &proof),
        Err(Ok(Error::Conflict))
    );
    let mut bad = *PROOF;
    bad.copy_within(288..384, 0);
    assert_eq!(
        client.try_register(&key, &SESSION, &BytesN::from_array(&env, &bad)),
        Err(Ok(Error::InvalidProof))
    );
}

#[test]
fn rejects_wrong_limbs_and_points() {
    let env = Env::default();
    let client = setup(&env, true, VK);
    let key = BytesN::from_array(&env, &KEY);
    let mut swapped = hex!("8a80e0f94cd0d1e5abe278c8595ee5996b9708961e7f22a82bb4e40f2f5ec8b9");
    swapped.rotate_left(16);
    assert_eq!(
        proof::verify(
            &env,
            &BytesN::from_array(&env, VK),
            &BytesN::from_array(&env, &swapped),
            &BytesN::from_array(&env, PROOF)
        ),
        Err(Error::InvalidProof)
    );
    for offset in [0, 288, 384, 480] {
        let mut bad = *PROOF;
        bad.copy_within(if offset == 0 { 288..384 } else { 0..96 }, offset);
        assert_eq!(
            client.try_register(&key, &SESSION, &BytesN::from_array(&env, &bad)),
            Err(Ok(Error::InvalidProof))
        );
    }
    for offset in [0, 96, 288, 384, 480] {
        let mut bad = *PROOF;
        bad[offset] ^= 1;
        assert!(client
            .try_register(&key, &SESSION, &BytesN::from_array(&env, &bad))
            .is_err());
        bad[offset] = 0x40;
        assert_eq!(
            client.try_register(&key, &SESSION, &BytesN::from_array(&env, &bad)),
            Err(Ok(Error::InvalidProof))
        );
    }
    assert_eq!(client.session(&key), None);
}

#[test]
fn registration_time_limits() {
    let env = Env::default();
    let client = setup(&env, true, VK);
    let key = BytesN::from_array(&env, &KEY);
    let proof = BytesN::from_array(&env, PROOF);
    for expires_at_ms in [NOW, NOW + 1, SESSION.expires_at_ms + 1000, u64::MAX] {
        let times = Session {
            expires_at_ms,
            ..SESSION
        };
        assert_eq!(
            client.try_register(&key, &times, &proof),
            Err(Ok(Error::Lifetime))
        );
    }
    for now in [ISSUED / 1000 - 1, SESSION.expires_at_ms / 1000, u64::MAX] {
        env.ledger().set_timestamp(now);
        assert_eq!(
            client.try_register(&key, &SESSION, &proof),
            Err(Ok(Error::Lifetime))
        );
    }
}

struct Signer {
    sk: SigningKey<MlDsa65>,
    pk: BytesN<1952>,
    sibling: Option<BytesN<32>>,
    key: BytesN<32>,
    proof: BytesN<576>,
}

impl Signer {
    fn new(env: &Env, index: usize) -> Self {
        let second = index == 2;
        let sk = SigningKey::from_seed(&[if second { 43 } else { 42 }; 32].into());
        let pk = BytesN::from_array(env, &sk.verifying_key().encode().into());
        let offset = if second { 32 } else { 0 };
        let sibling = (index != 1).then(|| {
            BytesN::<32>::from_array(env, SIBLINGS[offset..offset + 32].try_into().unwrap())
        });
        let hash = match &sibling {
            Some(bls) => {
                let leaf = Keccak256::new()
                    .chain_update(b"nanofetch:key:v1:ml-dsa-65-v1")
                    .chain_update(pk.to_array())
                    .finalize();
                Keccak256::new()
                    .chain_update(b"nanofetch:keyset:v1")
                    .chain_update(bls.to_array())
                    .chain_update(leaf)
                    .finalize()
            }
            None => Keccak256::digest(pk.to_array()),
        };
        let start = 1440 + index * 576;
        Self {
            sk,
            pk,
            sibling,
            key: BytesN::from_array(env, &hash.into()),
            proof: BytesN::from_array(env, SESSIONS[start..start + 576].try_into().unwrap()),
        }
    }

    fn observation(&self, end: u64) -> Observation {
        let mut raw = [0; 64];
        raw[16..32].copy_from_slice(&400000100u128.to_be_bytes());
        raw[56..].copy_from_slice(&(end - 400).to_be_bytes());
        self.observation_payload(end, &raw)
    }

    fn observation_payload(&self, end: u64, payload: &[u8]) -> Observation {
        Observation {
            key_hash: self.key.clone(),
            started_at_ms: end - 300,
            observed_at_ms: end,
            payload: Bytes::from_slice(self.pk.env(), payload),
        }
    }

    fn sign(
        &self,
        obs: &Observation,
        feed: [u8; 32],
        context: &[u8],
        random: bool,
    ) -> BytesN<3309> {
        let id = Sha256::new()
            .chain_update(b"nanofetch:register:v1")
            .chain_update(DEPLOYMENT)
            .chain_update(self.key.to_array())
            .chain_update(ISSUED.to_be_bytes())
            .chain_update(SESSION.expires_at_ms.to_be_bytes())
            .finalize();
        let mut payload = std::vec![0; obs.payload.len() as usize];
        obs.payload.copy_into_slice(&mut payload);
        let digest = Sha256::new()
            .chain_update(DOMAIN)
            .chain_update(id)
            .chain_update(feed)
            .chain_update(obs.started_at_ms.to_be_bytes())
            .chain_update(obs.observed_at_ms.to_be_bytes())
            .chain_update(Keccak256::digest(&payload))
            .finalize();
        let sk = self.sk.expanded_key();
        let signature = if random {
            sk.sign_randomized(&digest, context, &mut getrandom::SysRng)
        } else {
            sk.sign_deterministic(&digest, context)
        }
        .unwrap();
        BytesN::from_array(self.pk.env(), &signature.encode().into())
    }
}

#[test]
fn dual_key_end_to_end() {
    let env = Env::default();
    let client = setup(&env, true, &SESSIONS[..1440]);
    let signer = Signer::new(&env, 0);
    env.cost_estimate().budget().reset_tracker();
    client.register(&signer.key, &SESSION, &signer.proof);
    report(&env, "register (dual)");
    for random in [false, true] {
        let obs = signer.observation(NOW + u64::from(random));
        let sig = signer.sign(&obs, FEED, DOMAIN, random);
        let expected = Price {
            price: 400000100,
            trade_time_ms: obs.observed_at_ms - 400,
            observed_at_ms: obs.observed_at_ms,
        };
        assert_eq!(
            client.verify_observation_mldsa65(&obs, &signer.pk, &sig, &signer.sibling),
            expected
        );
        env.cost_estimate().budget().reset_tracker();
        let price = client.consume_price(&obs, &signer.pk, &sig, &signer.sibling);
        report(
            &env,
            if random {
                "consume_price (randomized)"
            } else {
                "consume_price (deterministic)"
            },
        );
        assert_eq!(price, expected);
        assert_eq!(client.latest(), Some(expected));
        assert_eq!(
            client.try_consume_price(&obs, &signer.pk, &sig, &signer.sibling),
            Err(Ok(Error::Replay))
        );
    }
    let rotated = Signer::new(&env, 2);
    client.register(&rotated.key, &SESSION, &rotated.proof);
    let obs = rotated.observation(NOW);
    let sig = rotated.sign(&obs, FEED, DOMAIN, false);
    assert_eq!(
        client.try_consume_price(&obs, &rotated.pk, &sig, &rotated.sibling),
        Err(Ok(Error::Replay))
    );
}

fn registered(env: &Env, index: usize) -> (NanoFetchClient<'_>, Signer) {
    let client = setup(env, index != 1, &SESSIONS[..1440]);
    let signer = Signer::new(env, index);
    client.register(&signer.key, &SESSION, &signer.proof);
    (client, signer)
}

#[test]
fn single_key_mode() {
    let env = Env::default();
    let (client, signer) = registered(&env, 1);
    let obs = signer.observation(NOW);
    let sig = signer.sign(&obs, FEED, DOMAIN, false);
    assert_eq!(
        client.try_consume_price(&obs, &signer.pk, &sig, &Some(signer.key.clone())),
        Err(Ok(Error::Key))
    );
    client.consume_price(&obs, &signer.pk, &sig, &None);
}

#[test]
fn rejects_unbound_keys_and_signatures() {
    let env = Env::default();
    let (client, signer) = registered(&env, 0);
    let obs = signer.observation(NOW);
    let sig = signer.sign(&obs, FEED, DOMAIN, false);
    for sibling in [None, Some(signer.key.clone())] {
        assert_eq!(
            client.try_consume_price(&obs, &signer.pk, &sig, &sibling),
            Err(Ok(Error::Key))
        );
    }
    let other = Signer::new(&env, 2);
    assert_eq!(
        client.try_consume_price(&obs, &other.pk, &sig, &signer.sibling),
        Err(Ok(Error::Key))
    );
    assert_eq!(
        client.try_consume_price(&other.observation(NOW), &other.pk, &sig, &other.sibling),
        Err(Ok(Error::UnknownSession))
    );
    let mut corrupt = sig.to_array();
    corrupt[0] ^= 1;
    for invalid in [
        BytesN::from_array(&env, &corrupt),
        signer.sign(&obs, FEED, b"", false),
        signer.sign(&obs, [1; 32], DOMAIN, false),
    ] {
        assert!(client
            .try_consume_price(&obs, &signer.pk, &invalid, &signer.sibling)
            .is_err());
    }
    let mut tampered = obs.clone();
    tampered.payload.set(31, 1);
    assert!(client
        .try_consume_price(&tampered, &signer.pk, &sig, &signer.sibling)
        .is_err());
    for offset in [0, 15, 32, 55] {
        let mut invalid = obs.clone();
        invalid.payload.set(offset, 1);
        let signed = signer.sign(&invalid, FEED, DOMAIN, false);
        assert_eq!(
            client.try_consume_price(&invalid, &signer.pk, &signed, &signer.sibling),
            Err(Ok(Error::Encoding))
        );
    }
    assert_eq!(client.latest(), None);
    client.consume_price(&obs, &signer.pk, &sig, &signer.sibling);
}

#[test]
fn live_time_boundaries() {
    let env = Env::default();
    let (client, signer) = registered(&env, 0);
    for (start, end, error) in [
        (NOW - 30_001, NOW - 30_001, Error::Stale),
        (NOW, NOW + 1_001, Error::Stale),
        (NOW - 10_001, NOW, Error::Duration),
        (NOW + 1, NOW, Error::Duration),
        (ISSUED - 1, ISSUED, Error::Duration),
        (
            SESSION.expires_at_ms - 1,
            SESSION.expires_at_ms,
            Error::Lifetime,
        ),
    ] {
        let obs = Observation {
            started_at_ms: start,
            ..signer.observation(end)
        };
        let sig = signer.sign(&obs, FEED, DOMAIN, false);
        assert_eq!(
            client.try_consume_price(&obs, &signer.pk, &sig, &signer.sibling),
            Err(Ok(error))
        );
    }
    for end in [NOW - 30_000, NOW + 1000] {
        let obs = Observation {
            started_at_ms: end - 10_000,
            ..signer.observation(end)
        };
        let sig = signer.sign(&obs, FEED, DOMAIN, false);
        client.consume_price(&obs, &signer.pk, &sig, &signer.sibling);
    }
    env.ledger().set_timestamp(SESSION.expires_at_ms / 1000);
    let obs = signer.observation(SESSION.expires_at_ms - 1);
    let sig = signer.sign(&obs, FEED, DOMAIN, false);
    assert_eq!(
        client.try_consume_price(&obs, &signer.pk, &sig, &signer.sibling),
        Err(Ok(Error::Lifetime))
    );
}

#[test]
fn cutoffs_check_ledger_and_observation_time() {
    for deployment in [false, true] {
        let env = Env::default();
        let (client, signer) = registered(&env, 0);
        let scope = (!deployment).then(|| signer.key.clone());
        assert!(client.try_revoke(&scope, &NOW).is_err());
        env.mock_all_auths();
        client.revoke(&scope, &(NOW + 1));
        assert_eq!(
            client.try_revoke(&scope, &(NOW + 2)),
            Err(Ok(Error::Untrusted))
        );
        let check = |end| {
            let obs = signer.observation(end);
            let sig = signer.sign(&obs, FEED, DOMAIN, false);
            client.try_consume_price(&obs, &signer.pk, &sig, &signer.sibling)
        };
        assert_eq!(check(NOW + 1), Err(Ok(Error::Untrusted)));
        assert!(check(NOW).is_ok());
        client.revoke(&scope, &NOW);
        assert_eq!(check(NOW - 1), Err(Ok(Error::Untrusted)));
        assert_eq!(
            client.try_register(&signer.key, &SESSION, &signer.proof),
            Err(Ok(Error::Untrusted))
        );
    }
}

#[test]
fn compare_read_only_verifiers() {
    let env = Env::default();
    let (client, signer) = registered(&env, 0);
    let raw = include_bytes!("../testdata/bls.bin");
    let pk = BytesN::from_array(&env, raw[..256].try_into().unwrap());
    let mut sig = BytesN::from_array(&env, raw[256..384].try_into().unwrap());
    let leaf = BytesN::from_array(&env, raw[384..].try_into().unwrap());
    let mut obs = signer.observation(NOW);
    let mut payload = [0u8; 64];
    obs.payload.copy_into_slice(&mut payload);
    payload[56..].copy_from_slice(&obs.started_at_ms.to_be_bytes());
    obs.payload = Bytes::from_array(&env, &payload);
    let ml = signer.sign(&obs, FEED, DOMAIN, false);
    env.cost_estimate().budget().reset_tracker();
    let expected = client.verify_observation_mldsa65(&obs, &signer.pk, &ml, &signer.sibling);
    report(&env, "verify_observation_mldsa65");
    env.cost_estimate().budget().reset_tracker();
    let actual = client.verify_observation_bls(&obs, &pk, &sig, &leaf);
    report(&env, "verify_observation_bls");
    assert_eq!(expected, actual);
    obs.payload.set(31, 0);
    assert_eq!(
        client.try_verify_observation_bls(&obs, &pk, &sig, &leaf),
        Err(Ok(Error::Signature))
    );
    sig.set(0, 1);
    assert_eq!(
        client.try_verify_observation_bls(&obs, &pk, &sig, &leaf),
        Err(Ok(Error::Encoding))
    );
    assert_eq!(client.latest(), None);
}

#[test]
fn shared_dual_key_vector_parity() {
    fn parse_hex<const N: usize>(json: &str, key: &str) -> [u8; N] {
        let needle = std::format!("\"{key}\": \"0x");
        let rest = json.split(&needle).nth(1).expect("missing vector key");
        let hex = rest.split('"').next().expect("unterminated hex");
        assert_eq!(hex.len(), N * 2);
        let mut out = [0u8; N];
        for (slot, pair) in out.iter_mut().zip(hex.as_bytes().as_chunks::<2>().0) {
            let hi = (pair[0] as char).to_digit(16).unwrap() as u8;
            let lo = (pair[1] as char).to_digit(16).unwrap() as u8;
            *slot = (hi << 4) | lo;
        }
        out
    }

    let vector = include_str!("../../../tee/tests/vectors/dual-key-v1.json");
    let vk: &[u8; 1440] = include_bytes!("../../testdata/dual/compact.key");
    let proof: &[u8; 576] = include_bytes!("../../testdata/dual/proof.bin");

    let env = Env::default();
    let client = setup(&env, true, vk);
    env.ledger().set_timestamp(1_800_000_000);

    let (result_part, session_part) = vector.split_once("\"session\"").unwrap();
    let key_hash = BytesN::from_array(&env, &parse_hex::<32>(result_part, "keyHash"));
    let leaf_bls = BytesN::from_array(&env, &parse_hex::<32>(result_part, "leafBls"));
    let leaf_mldsa = BytesN::from_array(&env, &parse_hex::<32>(result_part, "leafMlDsa"));
    let sig_bls = BytesN::from_array(&env, &parse_hex::<128>(result_part, "bls12381-g1-min-sig-v1"));
    let sig_mldsa = BytesN::from_array(&env, &parse_hex::<3309>(result_part, "ml-dsa-65-v1"));
    let pk_bls = BytesN::from_array(&env, &parse_hex::<256>(session_part, "bls12381-g1-min-sig-v1"));
    let pk_mldsa = BytesN::from_array(&env, &parse_hex::<1952>(session_part, "ml-dsa-65-v1"));
    let payload = Bytes::from_array(&env, &parse_hex::<64>(result_part, "payload"));

    client.register(&key_hash, &SESSION, &BytesN::from_array(&env, proof));
    let obs = Observation {
        key_hash,
        started_at_ms: 1_800_000_000_100,
        observed_at_ms: 1_800_000_000_400,
        payload,
    };
    let expected = Price {
        price: 400_000_100,
        trade_time_ms: 1_800_000_000_000,
        observed_at_ms: 1_800_000_000_400,
    };
    assert_eq!(
        client.verify_observation_bls(&obs, &pk_bls, &sig_bls, &leaf_mldsa),
        expected
    );
    assert_eq!(
        client.consume_price(&obs, &pk_mldsa, &sig_mldsa, &Some(leaf_bls)),
        expected
    );
}

fn curated_payload(price: u128) -> [u8; 32] {
    let mut raw = [0; 32];
    raw[16..].copy_from_slice(&price.to_be_bytes());
    raw
}

#[test]
fn consume_curated_uint128_payload() {
    let env = Env::default();
    let (client, signer) = registered(&env, 0);
    let obs = signer.observation_payload(NOW, &curated_payload(400000100));
    let sig = signer.sign(&obs, FEED, DOMAIN, false);
    let expected = Price {
        price: 400000100,
        trade_time_ms: 0,
        observed_at_ms: NOW,
    };
    assert_eq!(
        client.verify_observation_mldsa65(&obs, &signer.pk, &sig, &signer.sibling),
        expected
    );
    assert_eq!(
        client.consume_price(&obs, &signer.pk, &sig, &signer.sibling),
        expected
    );
    assert_eq!(client.latest(), Some(expected));
}

#[test]
fn rejects_curated_payload_padding_and_lengths() {
    let env = Env::default();
    let (client, signer) = registered(&env, 0);
    let mut padded = curated_payload(400000100);
    padded[0] = 1;
    let obs = signer.observation_payload(NOW, &padded);
    let sig = signer.sign(&obs, FEED, DOMAIN, false);
    assert_eq!(
        client.try_consume_price(&obs, &signer.pk, &sig, &signer.sibling),
        Err(Ok(Error::Encoding))
    );
    padded[0] = 0;
    padded[15] = 1;
    let obs = signer.observation_payload(NOW, &padded);
    let sig = signer.sign(&obs, FEED, DOMAIN, false);
    assert_eq!(
        client.try_consume_price(&obs, &signer.pk, &sig, &signer.sibling),
        Err(Ok(Error::Encoding))
    );
    for length in [0usize, 31, 33, 63, 65] {
        let mut raw = std::vec![0; length];
        if length >= 32 {
            raw[16..32].copy_from_slice(&400000100u128.to_be_bytes());
        }
        let obs = signer.observation_payload(NOW, &raw);
        let sig = signer.sign(&obs, FEED, DOMAIN, false);
        assert_eq!(
            client.try_consume_price(&obs, &signer.pk, &sig, &signer.sibling),
            Err(Ok(Error::Encoding))
        );
    }
    assert_eq!(client.latest(), None);
}
