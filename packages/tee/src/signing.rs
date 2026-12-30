//! The lock serializes key transitions, NSM reads and signing. No lock is
//! held across an await. Admissions carry a generation, never a key copy.
use crate::{
    fetch::Roots,
    policy::Policy,
    provider::{Evidence, TeeProvider},
    wire::*,
};
use anyhow::{Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use blst::min_sig::SecretKey;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sha3::Keccak256;
use std::{
    sync::{Mutex, MutexGuard},
    time::{Duration, Instant},
};
use tokio::{sync::watch, time::timeout};

const DST: &[u8] = b"BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_";
const NSM: Failure = Failure(503, "NSM_UNAVAILABLE");
const UNKNOWN: Failure = Failure(409, "KEY_UNKNOWN");
const EXPIRED: Failure = Failure(409, "KEY_EXPIRED");
const RETIRED: Failure = Failure(409, "KEY_RETIRED");
const FULL: Failure = Failure(409, "KEY_SLOTS_FULL");
const UPSTREAM: Failure = Failure(502, "UPSTREAM_FAILED");

type Hash = [u8; 32];
fn encoded(bytes: &[u8]) -> String {
    format!("0x{}", hex::encode(bytes))
}
fn digest(domain: &[u8], fields: &[&[u8]]) -> Hash {
    let mut h = Sha256::new();
    h.update(domain);
    for field in fields {
        h.update(field)
    }
    h.finalize().into()
}
fn boot_hash(release: &Hash, ca: &Hash, key: &Hash, ttl: u32) -> Hash {
    digest(
        b"nanofetch:boot:v1",
        &[release, ca, key, &ttl.to_be_bytes()],
    )
}
fn session_id(deployment: &Hash, key: &Hash, issued: u64, expires: u64) -> Hash {
    digest(
        b"nanofetch:register:v1",
        &[
            deployment,
            key,
            &issued.to_be_bytes(),
            &expires.to_be_bytes(),
        ],
    )
}
fn message(session: &Hash, feed: &Hash, start: u64, end: u64, payload: &[u8]) -> Hash {
    digest(
        b"nanofetch:receipt:v1",
        &[
            session,
            feed,
            &start.to_be_bytes(),
            &end.to_be_bytes(),
            &Keccak256::digest(payload),
        ],
    )
}
// blst serializes each Fp2 as c1,c0. EIP-2537 uses c0,c1 and pads
// each field on the left to 64 bytes.
fn g2(bytes: [u8; 192]) -> [u8; 256] {
    let mut out = [0; 256];
    for (i, src) in [1, 0, 3, 2].into_iter().enumerate() {
        out[64 * i + 16..64 * i + 64].copy_from_slice(&bytes[48 * src..48 * src + 48])
    }
    out
}
fn g1(bytes: [u8; 96]) -> [u8; 128] {
    let mut out = [0; 128];
    out[16..64].copy_from_slice(&bytes[..48]);
    out[80..].copy_from_slice(&bytes[48..]);
    out
}

// Keep the signing interface private. The collection path creates this
// value only after it checks the TLS interval, ABI payload and policy guards.
struct Observation<'a> {
    session: &'a Hash,
    feed: &'a Hash,
    start: u64,
    end: u64,
    payload: &'a [u8],
}

trait SessionSigner {
    fn public_key(&self) -> [u8; 256];
    fn sign_observation(&self, observation: Observation<'_>) -> [u8; 128];
}
impl SessionSigner for SecretKey {
    fn public_key(&self) -> [u8; 256] {
        g2(self.sk_to_pk().serialize())
    }
    fn sign_observation(&self, observation: Observation<'_>) -> [u8; 128] {
        let Observation {
            session,
            feed,
            start,
            end,
            payload,
        } = observation;
        g1(self
            .sign(&message(session, feed, start, end, payload), DST, &[])
            .serialize())
    }
}

enum Phase {
    Pending(Value),
    Active,
    Retiring,
}
struct Slot {
    // blst implements Zeroize on Drop. Keep its allocation stable on removal
    // of the adjacent slot. Only the lock owner can use or erase the key.
    secret: Box<SecretKey>,
    hash: Hash,
    session: Hash,
    generation: u64,
    issued: u64,
    expires: u64,
    deadline: Instant,
    phase: Phase,
    jobs: usize,
    cancel: watch::Sender<()>,
}
impl Slot {
    fn retire(&mut self) {
        self.phase = Phase::Retiring
    }
    fn info(&self) -> Value {
        let state = match self.phase {
            Phase::Pending(_) => "pending",
            Phase::Active => "active",
            Phase::Retiring => "retiring",
        };
        json!({"keyHash":encoded(&self.hash),"sessionGeneration":self.generation,"state":state,"issuedAtMs":self.issued,"expiresAtMs":self.expires,"inFlight":self.jobs})
    }
}

struct State<P> {
    provider: P,
    last_time: u64,
    generation: u64,
    replica: Option<String>,
    slots: Vec<Slot>,
    stopped: bool,
}

impl<P: TeeProvider> State<P> {
    fn prune(&mut self) {
        let now = Instant::now();
        self.slots.retain(|s| {
            now < s.deadline
                && self.last_time < s.expires
                && (s.jobs != 0 || !matches!(s.phase, Phase::Retiring))
        });
    }

    fn read(&mut self, data: Option<&Hash>) -> Outcome<Evidence> {
        let evidence = self.provider.read(data);
        match evidence {
            Ok(q) if q.timestamp >= self.last_time && (1..=MAX_SAFE).contains(&q.timestamp) => {
                self.last_time = q.timestamp;
                self.prune();
                Ok(q)
            }
            _ => {
                // A rollback or loss of the trusted clock cancels all admissions.
                self.slots.clear();
                Err(NSM)
            }
        }
    }
    fn locate(&self, generation: u64, hash: &Hash) -> Outcome<usize> {
        self.slots
            .iter()
            .position(|s| s.generation == generation && s.hash == *hash)
            .ok_or(UNKNOWN)
    }
    fn switch(&mut self, generation: u64, hash: &Hash, activate: bool) -> Outcome<Value> {
        let index = match self.locate(generation, hash) {
            Ok(i) => i,
            Err(_)
                if !activate
                    && generation <= self.generation
                    && !self
                        .slots
                        .iter()
                        .any(|s| s.generation == generation || s.hash == *hash) =>
            {
                return Ok(json!({"ok":true}));
            }
            _ => return Err(UNKNOWN),
        };
        if activate {
            if matches!(self.slots[index].phase, Phase::Retiring) {
                return Err(RETIRED);
            }
            for (i, s) in self.slots.iter_mut().enumerate() {
                if i == index {
                    s.phase = Phase::Active
                } else if matches!(s.phase, Phase::Active) {
                    s.retire()
                }
            }
        } else {
            self.slots[index].retire();
        }
        self.prune();
        Ok(json!({"ok":true}))
    }
}

pub struct Sessions<P> {
    boot: u64,
    deployment: Hash,
    ca: Hash,
    release: Hash,
    state: Mutex<State<P>>,
}

struct Admission<'a, P: TeeProvider> {
    signer: &'a Sessions<P>,
    generation: u64,
    key: Hash,
    cancel: watch::Receiver<()>,
}
impl<P: TeeProvider> Drop for Admission<'_, P> {
    fn drop(&mut self) {
        let mut state = self.signer.lock();
        if let Ok(i) = state.locate(self.generation, &self.key) {
            state.slots[i].jobs -= 1;
            state.prune();
        }
    }
}

impl<P: TeeProvider> Sessions<P> {
    pub fn new(provider: P, release: Hash, ca: Hash) -> Result<Self> {
        let deployment = provider.deployment(&release, &ca);
        let entropy = provider.random()?;
        let boot = u64::from_be_bytes(entropy[..8].try_into()?) & MAX_SAFE;
        ensure!(boot != 0);
        Ok(Self {
            boot,
            deployment,
            ca,
            release,
            state: Mutex::new(State {
                provider,
                last_time: 0,
                generation: 0,
                replica: None,
                slots: Vec::with_capacity(2),
                stopped: false,
            }),
        })
    }
    fn lock(&self) -> MutexGuard<'_, State<P>> {
        let mut state = self.state.lock().unwrap_or_else(|e| {
            let mut state = e.into_inner();
            state.slots.clear();
            state.stopped = true;
            state
        });
        state.prune();
        state
    }
    pub fn expire(&self) {
        drop(self.lock())
    }
    pub fn shutdown(&self) {
        let mut state = self.lock();
        state.stopped = true;
        state.slots.clear();
    }
    pub fn health(&self) -> Value {
        let state = self.lock();
        let keys: Vec<_> = state.slots.iter().map(Slot::info).collect();
        let jobs: usize = state.slots.iter().map(|s| s.jobs).sum();
        json!({"ok":true,"ready":!state.stopped,"protocolVersion":VERSION,"bootGeneration":self.boot,"releaseTag":encoded(&self.release),"caHash":encoded(&self.ca),"activeJobs":jobs,"keys":keys})
    }
    fn checked(&self, c: &Command<'_>) -> Outcome<MutexGuard<'_, State<P>>> {
        let state = self.lock();
        if state.stopped
            || c.boot_generation != self.boot
            || state.replica.as_ref().is_some_and(|r| r != c.replica_id)
        {
            return Err(STALE);
        }
        Ok(state)
    }

    pub fn control(&self, c: &Command<'_>) -> Outcome<Value> {
        let mut state = self.checked(c)?;
        let generation = c.session_generation;
        if c.command != Action::Boot {
            let key = hash(c.key_hash.ok_or(BAD)?).map_err(|_| BAD)?;
            return state.switch(generation, &key, c.command == Action::Activate);
        }
        let ttl = c.ttl_seconds.ok_or(BAD)?;
        if let Some(slot) = state.slots.iter().find(|s| s.generation == generation) {
            if let Phase::Pending(ref result) = slot.phase
                && result["ttlSeconds"] == ttl
            {
                return Ok(result.clone());
            }
            return Err(RETIRED);
        }
        if generation <= state.generation {
            return Err(RETIRED);
        }
        if state.slots.len() >= 2
            || state
                .slots
                .iter()
                .any(|s| matches!(s.phase, Phase::Pending(_)))
        {
            return Err(FULL);
        }
        let secret = {
            let ikm = state.provider.random().map_err(|_| NSM)?;
            Box::new(SecretKey::key_gen(&ikm, &[]).map_err(|_| NSM)?)
        };
        let public = secret.public_key();
        let key: Hash = Keccak256::digest(public).into();
        let data = boot_hash(&self.release, &self.ca, &key, ttl);
        let deadline = Instant::now() + Duration::from_secs(ttl.into());
        let q = state.read(Some(&data))?;
        let issued = q.timestamp;
        let expires = issued
            .checked_add(u64::from(ttl) * 1000)
            .filter(|v| *v <= MAX_SAFE)
            .ok_or(NSM)?;
        if Instant::now() >= deadline {
            return Err(EXPIRED);
        }
        let session = session_id(&self.deployment, &key, issued, expires);
        let result = json!({"ok":true,"replicaId":c.replica_id,"bootGeneration":self.boot,"sessionGeneration":generation,
            "deploymentId":encoded(&self.deployment),"keyHash":encoded(&key),"publicKey":encoded(&public),
            "issuedAtMs":issued,"expiresAtMs":expires,"ttlSeconds":ttl,"bootUserData":encoded(&data),
            "attestationDocument":STANDARD.encode(q.document)});
        state.slots.push(Slot {
            secret,
            hash: key,
            session,
            generation,
            issued,
            expires,
            deadline,
            phase: Phase::Pending(result.clone()),
            jobs: 0,
            cancel: watch::channel(()).0,
        });
        state.generation = generation;
        state.replica = Some(c.replica_id.into());
        Ok(result)
    }

    fn admit(&self, c: &Command<'_>) -> Outcome<Admission<'_, P>> {
        let mut state = self.checked(c)?;
        let generation = c.session_generation;
        let key = hash(c.key_hash.ok_or(BAD)?).map_err(|_| BAD)?;
        let i = state.locate(generation, &key)?;
        let slot = &mut state.slots[i];
        if !matches!(slot.phase, Phase::Active) {
            return Err(RETIRED);
        }
        slot.jobs += 1;
        Ok(Admission {
            signer: self,
            generation,
            key,
            cancel: slot.cancel.subscribe(),
        })
    }

    pub async fn collect(&self, c: &Command<'_>, roots: &Roots) -> Outcome<Value> {
        let mut job = self.admit(c)?;
        let p = Policy::parse_with_limits(
            c.policy.ok_or(INVALID)?.get().as_bytes(),
            c.program_limits.ok_or(INVALID)?,
        )
        .map_err(|_| INVALID)?;
        if p.hash() != hash(c.policy_hash.ok_or(INVALID)?).map_err(|_| INVALID)? {
            return Err(INVALID);
        }
        let feed = p.feed_id(&self.deployment);
        let start = {
            let mut state = self.lock();
            let q = state.read(None)?;
            let i = state
                .locate(job.generation, &job.key)
                .map_err(|_| EXPIRED)?;
            if q.timestamp < state.slots[i].issued {
                return Err(NSM);
            }
            q.timestamp
        };
        let fetched = tokio::select! {
            _=job.cancel.changed()=>return Err(EXPIRED),
            result=timeout(Duration::from_millis(p.timeout_ms()),roots.fetch(&p,start))=>result.map_err(|_|TIMEOUT)?.map_err(|_|UPSTREAM)?
        };
        let prepared = p
            .prepare(&fetched.body, start)
            .map_err(|_| Failure(422, "EVALUATION_FAILED"))?;
        let mut state = self.lock();
        let end = state.read(None)?.timestamp;
        let i = state
            .locate(job.generation, &job.key)
            .map_err(|_| EXPIRED)?;
        let slot = &state.slots[i];
        if start < slot.issued || end < start || end >= slot.expires {
            return Err(EXPIRED);
        }
        if end > fetched.valid_until_ms {
            return Err(UPSTREAM);
        }
        if end - start > p.max_duration_ms() {
            return Err(TIMEOUT);
        }
        let payload = prepared
            .finish(end)
            .map_err(|_| Failure(422, "GUARD_FAILED"))?;
        if Instant::now() >= slot.deadline {
            return Err(EXPIRED);
        }
        let signature = slot.secret.sign_observation(Observation {
            session: &slot.session,
            feed: &feed,
            start,
            end,
            payload: &payload,
        });
        Ok(
            json!({"ok":true,"jobId":c.job_id,"attemptGeneration":c.attempt_generation,"replicaId":c.replica_id,
            "bootGeneration":self.boot,"sessionGeneration":job.generation,
            "result":{"payload":encoded(&payload),"keyHash":encoded(&slot.hash),"startedAtMs":start,"observedAtMs":end,"signature":encoded(&signature)}}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use blst::{
        BLST_ERROR,
        min_sig::{PublicKey, Signature},
    };
    use std::{cell::Cell, sync::Arc};
    use zeroize::Zeroizing;

    fn bytes(v: &Value) -> Vec<u8> {
        hex::decode(v.as_str().unwrap().strip_prefix("0x").unwrap()).unwrap()
    }

    #[test]
    fn review_vectors_match_bls_and_signed_bytes() {
        let reg: Value =
            serde_json::from_slice(include_bytes!("../../../docs/examples/registration.json"))
                .unwrap();
        let obs: Value =
            serde_json::from_slice(include_bytes!("../../../docs/examples/observation.json"))
                .unwrap();
        let session = &reg["session"];
        let expected = &obs["expected"];
        let result = &obs["result"];
        let public = bytes(&session["publicKey"]);
        let key: Hash = Keccak256::digest(&public).into();
        assert_eq!(encoded(&key), session["keyHash"]);
        assert_eq!(
            encoded(&boot_hash(&[6; 32], &[5; 32], &key, 86400)),
            reg["bootUserData"]
        );
        let deployment = hash(session["deploymentId"].as_str().unwrap()).unwrap();
        let id = session_id(
            &deployment,
            &key,
            session["issuedAtMs"].as_u64().unwrap(),
            session["expiresAtMs"].as_u64().unwrap(),
        );
        assert_eq!(encoded(&id), reg["sessionId"]);
        let policy = Policy::parse(include_bytes!("../../../docs/examples/policy.json")).unwrap();
        let feed = policy.feed_id(&deployment);
        assert_eq!(encoded(&feed), expected["feedId"]);
        let start = result["startedAtMs"].as_u64().unwrap();
        let end = result["observedAtMs"].as_u64().unwrap();
        let payload = policy
            .evaluate(&serde_json::to_vec(&obs["response"]).unwrap(), start, end)
            .unwrap();
        assert_eq!(encoded(&payload), result["payload"]);
        let msg = message(&id, &feed, start, end, &payload);
        assert_eq!(encoded(&msg), expected["message"]);
        let pk = PublicKey::key_validate(
            &[
                &public[80..128],
                &public[16..64],
                &public[208..256],
                &public[144..192],
            ]
            .concat(),
        )
        .unwrap();
        assert_eq!(g2(pk.serialize()).as_slice(), public);
        let sig = bytes(&result["signature"]);
        let signature =
            Signature::sig_validate(&[&sig[16..64], &sig[80..128]].concat(), true).unwrap();
        assert_eq!(g1(signature.serialize()).as_slice(), sig);
        assert_eq!(
            signature.verify(true, &msg, DST, &[], &pk, true),
            BLST_ERROR::BLST_SUCCESS
        );
        let wrong = message(&id, &feed, start, end + 1, &payload);
        assert_ne!(
            signature.verify(true, &wrong, DST, &[], &pk, true),
            BLST_ERROR::BLST_SUCCESS
        );
    }

    #[test]
    fn different_requests_share_a_key_but_cannot_share_a_signature() {
        let sessions = sessions();
        let key = boot(&sessions, 1);
        control(&sessions, "activate", 1, &key).unwrap();
        let state = sessions.lock();
        let slot = &state.slots[0];
        let public = slot.secret.sk_to_pk();
        let source = include_str!("../../../docs/examples/policy.json");
        let body = br#"[{"price":"4.00000100","time":150}]"#;
        let mut first: Option<Hash> = None;
        for request in [source.to_owned(), source.replace("asset=BTC", "asset=ETH")] {
            let p = Policy::parse(request.as_bytes()).unwrap();
            let payload = p.evaluate(body, 150, 200).unwrap();
            let feed = p.feed_id(&sessions.deployment);
            let bytes = slot.secret.sign_observation(Observation {
                session: &slot.session,
                feed: &feed,
                start: 150,
                end: 200,
                payload: &payload,
            });
            let sig =
                Signature::sig_validate(&[&bytes[16..64], &bytes[80..]].concat(), true).unwrap();
            let msg = message(&slot.session, &feed, 150, 200, &payload);
            assert_eq!(
                sig.verify(true, &msg, DST, &[], &public, true),
                BLST_ERROR::BLST_SUCCESS
            );
            if let Some(previous) = first {
                assert_ne!(
                    sig.verify(true, &previous, DST, &[], &public, true),
                    BLST_ERROR::BLST_SUCCESS
                );
            }
            first = Some(msg);
        }
        assert_eq!(state.generation, 1);
    }

    // Test inputs exercise lifecycle transitions only. No transport or
    // executable accepts synthetic evidence.
    struct Readings {
        entropy: Cell<u8>,
        time: Cell<u64>,
    }
    impl TeeProvider for Readings {
        fn random(&self) -> Result<Zeroizing<Vec<u8>>> {
            let next = self.entropy.get() + 1;
            self.entropy.set(next);
            Ok(Zeroizing::new(vec![next; 32]))
        }
        fn read(&self, _: Option<&Hash>) -> Result<Evidence> {
            ensure!(self.time.get() != 0);
            Ok(Evidence {
                timestamp: self.time.get(),
                document: vec![],
            })
        }
        fn deployment(&self, _: &Hash, _: &Hash) -> Hash {
            [1; 32]
        }
    }
    type TestSessions = Sessions<Readings>;
    fn sessions() -> TestSessions {
        Sessions::new(
            Readings {
                time: Cell::new(100),
                entropy: Cell::new(0),
            },
            [2; 32],
            [3; 32],
        )
        .unwrap()
    }
    fn command(s: &TestSessions, name: &str, generation: u64, key: &str) -> Vec<u8> {
        let mut cmd = json!({"command":name,"replicaId":"i-1","bootGeneration":s.boot,"sessionGeneration":generation});
        if name == "boot" {
            cmd["ttlSeconds"] = 1.into()
        } else {
            cmd["keyHash"] = key.into();
            if name == "collect" {
                cmd["jobId"] = "a".repeat(64).into();
                cmd["attemptGeneration"] = 1.into();
                cmd["policyHash"] = encoded(&[1; 32]).into();
                cmd["policy"] = json!({});
                cmd["programLimits"] = json!(crate::limits::ProgramLimits::MAX);
            }
        }
        serde_json::to_vec(&cmd).unwrap()
    }
    fn control(s: &TestSessions, name: &str, generation: u64, key: &str) -> Outcome<Value> {
        s.control(&Command::parse(&command(s, name, generation, key)).unwrap())
    }
    fn admit<'a>(
        s: &'a TestSessions,
        generation: u64,
        key: &str,
    ) -> Outcome<Admission<'a, Readings>> {
        s.admit(&Command::parse(&command(s, "collect", generation, key)).unwrap())
    }
    fn boot(s: &TestSessions, n: u64) -> String {
        control(s, "boot", n, "").unwrap()["keyHash"]
            .as_str()
            .unwrap()
            .into()
    }
    #[test]
    fn race_renewals_and_drain_admitted_jobs() {
        let s = Arc::new(sessions());
        let first = boot(&s, 1);
        assert!(admit(&s, 1, &first).is_err());
        control(&s, "activate", 1, &first).unwrap();
        let job = admit(&s, 1, &first).unwrap();
        let other = s.clone();
        let retry = std::thread::spawn(move || boot(&other, 2));
        let second = boot(&s, 2);
        assert_eq!(retry.join().unwrap(), second);
        let bytes = command(&s, "boot", 2, "");
        let mut mismatch = Command::parse(&bytes).unwrap();
        mismatch.ttl_seconds = Some(2);
        assert_eq!(s.control(&mismatch), Err(RETIRED));
        assert_ne!(first, second);
        assert!(admit(&s, 2, &second).is_err());
        control(&s, "activate", 2, &second).unwrap();
        assert!(admit(&s, 1, &first).is_err());
        assert!(admit(&s, 1, &second).is_err());
        assert!(admit(&s, 2, &second).is_ok());
        assert_eq!(control(&s, "boot", 3, ""), Err(FULL));
        assert_eq!(control(&s, "activate", 1, &first), Err(RETIRED));
        control(&s, "retire", 1, &first).unwrap();
        assert_eq!(s.health()["activeJobs"], 1);
        drop(job);
        control(&s, "retire", 1, &first).unwrap();
        assert_eq!(s.lock().slots.len(), 1);
        let third = boot(&s, 3);
        control(&s, "retire", 3, &third).unwrap();
        assert!(admit(&s, 2, &second).is_ok());
        assert_eq!(control(&s, "boot", 3, ""), Err(RETIRED));
    }
    #[test]
    fn expiry_rollback_and_clock_loss_cancel_admissions() {
        for time in [0, 99, 1100] {
            let s = sessions();
            let key = boot(&s, 1);
            control(&s, "activate", 1, &key).unwrap();
            let job = admit(&s, 1, &key).unwrap();
            let mut state = s.lock();
            state.provider.time.set(time);
            assert_eq!(state.read(None).is_ok(), time == 1100);
            assert!(state.slots.is_empty());
            assert!(job.cancel.has_changed().is_err());
        }
    }
    #[test]
    fn stale_boot_cannot_retire_new_generation() {
        let s = sessions();
        let first = boot(&s, 1);
        let bytes = command(&s, "retire", 1, &first);
        let mut c = Command::parse(&bytes).unwrap();
        c.boot_generation += 1;
        assert_eq!(s.control(&c), Err(STALE));
        assert_eq!(first, boot(&s, 1));
        s.shutdown();
        assert!(s.lock().slots.is_empty());
        assert!(control(&s, "boot", 2, "").is_err());
    }
}
