//! Parse each policy once. Hash and transmit the same immutable HTTP request.
pub(crate) mod json;

use anyhow::{Context, Result, ensure};
use sha2::{Digest, Sha256};
use sha3::Keccak256;
use std::fmt::Write;
use url::Url;

use crate::dsl::{Evaluation, Program};
use crate::limits::ProgramLimits;

pub(crate) const MAX_SAFE: u64 = (1 << 53) - 1;
pub(crate) const MAX_SIZE: usize = 65_536;
const MAX_HEAD: usize = 16_384;
const MAX_BODY: usize = 1_048_576;

pub struct Policy {
    host: String,
    request: Vec<u8>,
    hash: [u8; 32],
    schema_hash: [u8; 32],
    request_hash: [u8; 32],
    max_duration_ms: u64,
    timeout_ms: u64,
    max_header_bytes: usize,
    max_body_bytes: usize,
    pq_hybrid_tls: bool,
    program: Program,
    limits: ProgramLimits,
}

fn digest(tag: &[u8], fields: &[&[u8]]) -> [u8; 32] {
    let mut state = Sha256::new();
    state.update(b"nanofetch:");
    state.update(tag);
    state.update(b":v1");
    for field in fields {
        state.update(field);
    }
    state.finalize().into()
}

impl Policy {
    pub fn parse(raw: &[u8]) -> Result<Self> {
        Self::parse_with_limits(raw, ProgramLimits::MAX)
    }

    pub fn parse_with_limits(raw: &[u8], limits: ProgramLimits) -> Result<Self> {
        ensure!(limits.valid(), "invalid program limits");
        let (document, canonical) = json::document(raw, limits.max_json_depth)?;
        let p = document.fields(&["version", "transport", "program", "time"], &[])?;
        p["version"].positive(1)?;
        let time = p["time"].fields(&["maxRequestDurationMs"], &[])?;
        let max_duration_ms = time["maxRequestDurationMs"].positive(30_000)?;
        let t = p["transport"].fields(
            &[
                "method",
                "url",
                "pqHybridTls",
                "maxHeaderBytes",
                "maxBodyBytes",
                "timeoutMs",
            ],
            &["headers", "body"],
        )?;
        let timeout_ms = t["timeoutMs"].positive(max_duration_ms)?;
        let max_header_bytes = t["maxHeaderBytes"].positive(MAX_HEAD as u64)? as usize;
        let max_body_bytes = t["maxBodyBytes"].positive(MAX_BODY as u64)? as usize;
        let pq_hybrid_tls = t["pqHybridTls"].boolean()?;
        let (host, request) = serialize_request(t, limits.max_json_depth)?;
        let program = Program::compile(&p["program"], limits.max_expression_depth)?;
        Ok(Self {
            hash: digest(b"policy", &[&canonical]),
            schema_hash: Keccak256::digest(program.signature()).into(),
            request_hash: Sha256::digest(&request).into(),
            host,
            request,
            max_duration_ms,
            timeout_ms,
            max_header_bytes,
            max_body_bytes,
            pq_hybrid_tls,
            program,
            limits,
        })
    }

    pub fn hash(&self) -> [u8; 32] {
        self.hash
    }
    pub fn schema_hash(&self) -> [u8; 32] {
        self.schema_hash
    }
    pub fn request_hash(&self) -> [u8; 32] {
        self.request_hash
    }
    pub fn spec_id(&self) -> [u8; 32] {
        digest(
            b"spec",
            &[&self.schema_hash, &self.hash, &self.request_hash],
        )
    }
    pub fn feed_id(&self, deployment_id: &[u8; 32]) -> [u8; 32] {
        digest(b"feed", &[deployment_id, &self.spec_id()])
    }
    pub fn host(&self) -> &str {
        &self.host
    }
    pub fn request(&self) -> &[u8] {
        &self.request
    }
    pub fn max_duration_ms(&self) -> u64 {
        self.max_duration_ms
    }
    pub fn timeout_ms(&self) -> u64 {
        self.timeout_ms
    }
    pub fn max_header_bytes(&self) -> usize {
        self.max_header_bytes
    }
    pub fn max_body_bytes(&self) -> usize {
        self.max_body_bytes
    }
    pub fn pq_hybrid_tls(&self) -> bool {
        self.pq_hybrid_tls
    }

    /// Encode the payload before the enclave reads its second timestamp.
    pub fn prepare<'a>(&'a self, body: &'a [u8], started_ms: u64) -> Result<Prepared<'a>> {
        ensure!((1..=MAX_SAFE).contains(&started_ms), "invalid start time");
        ensure!(
            body.len() <= self.max_body_bytes,
            "response exceeds maxBodyBytes"
        );
        let evaluation = self.program.evaluate(
            json::response(body, self.limits.max_json_depth)?,
            self.limits,
        )?;
        Ok(Prepared {
            evaluation,
            started_ms,
            max_duration_ms: self.max_duration_ms,
        })
    }

    pub fn evaluate(&self, body: &[u8], started_ms: u64, observed_ms: u64) -> Result<Vec<u8>> {
        self.prepare(body, started_ms)?.finish(observed_ms)
    }
}

pub struct Prepared<'a> {
    evaluation: Evaluation<'a>,
    started_ms: u64,
    max_duration_ms: u64,
}

impl Prepared<'_> {
    /// Release the payload only after all guards accept the signed observation time.
    pub fn finish(self, observed_ms: u64) -> Result<Vec<u8>> {
        ensure!(
            observed_ms <= MAX_SAFE
                && observed_ms >= self.started_ms
                && observed_ms - self.started_ms <= self.max_duration_ms,
            "invalid observation interval"
        );
        self.evaluation.finish(observed_ms)
    }
}

// Validate the authority as written. URL parsers discard an explicit default port
// and can normalize dot segments, IPv4 spellings and escaped host characters.
fn target(url: &str) -> Result<(&str, &str)> {
    ensure!(
        url.bytes().all(|b| b.is_ascii_graphic()) && !url.contains(['#', '\\', '{', '}']),
        "invalid URL"
    );
    for (i, _) in url.match_indices('%') {
        ensure!(
            url.as_bytes()
                .get(i + 1..i + 3)
                .is_some_and(|s| s.iter().all(u8::is_ascii_hexdigit)),
            "invalid URL escape"
        );
    }
    let authority = url.strip_prefix("https://").context("expected HTTPS")?;
    let (host, path) = authority.split_at(authority.find('/').context("missing absolute path")?);
    ensure!(
        host.len() <= 253
            && host.contains('.')
            && host.split('.').all(|label| {
                (1..=63).contains(&label.len())
                    && !label.starts_with('-')
                    && !label.ends_with('-')
                    && label
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            }),
        "expected a lower-case DNS name without a port"
    );
    let parsed = Url::parse(url)?;
    ensure!(
        parsed.as_str() == url && parsed.domain() == Some(host),
        "URL needs normalization or uses an IP address"
    );
    // As in the SDK, this checks the DNS name only. The relay must reject
    // non-public addresses on every lookup and connect to a checked address.
    Ok((host, path))
}

fn allowed_header(key: &str) -> bool {
    if key.is_empty()
        || !key.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || b"!#$%&'*+.^_`|~-".contains(&b)
        })
        || key.starts_with("proxy-")
        || key.starts_with("x-forwarded-")
        || matches!(
            key,
            "host"
                | "accept-encoding"
                | "connection"
                | "content-type"
                | "content-length"
                | "transfer-encoding"
                | "te"
                | "trailer"
                | "keep-alive"
                | "upgrade"
                | "expect"
                | "authorization"
                | "www-authenticate"
                | "authentication-info"
                | "cookie"
                | "cookie2"
                | "set-cookie"
                | "set-cookie2"
                | "forwarded"
                | "via"
        )
    {
        return false;
    }
    let mut previous = "";
    for word in key.split(['-', '_']) {
        if matches!(
            word,
            "authorization" | "apikey" | "token" | "secret" | "password" | "cookie"
        ) || (previous == "api" && word == "key")
        {
            return false;
        }
        previous = word;
    }
    true
}

fn serialize_request(t: &json::Fields<'_>, max_depth: u8) -> Result<(String, Vec<u8>)> {
    let method = t["method"].string()?;
    ensure!(matches!(method, "GET" | "POST"), "invalid method");
    let (host, path) = target(t["url"].literal()?)?;
    let mut head = format!(
        "{method} {path} HTTP/1.1\r\nHost: {host}\r\nAccept-Encoding: identity\r\nConnection: close\r\n"
    );
    if let Some(headers) = t.get("headers") {
        let headers = headers.array()?;
        ensure!(!headers.is_empty(), "empty header list");
        let mut previous = "";
        for header in headers {
            let h = header.fields(&["k", "v"], &[])?;
            let k = h["k"].string()?;
            let v = h["v"].literal()?;
            ensure!(
                k > previous && allowed_header(k),
                "invalid or unordered header"
            );
            ensure!(
                !v.is_empty() && v.trim() == v && v.bytes().all(|b| (32..=126).contains(&b)),
                "invalid header value"
            );
            write!(head, "{k}: {v}\r\n")?;
            previous = k;
        }
    }
    let body = if method == "POST" {
        let bytes = t
            .get("body")
            .context("missing POST body")?
            .literal()?
            .as_bytes();
        ensure!(
            json::document(bytes, max_depth)?.1 == bytes,
            "noncanonical POST body"
        );
        write!(
            head,
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            bytes.len()
        )?;
        bytes
    } else {
        ensure!(!t.contains_key("body"), "GET body");
        &[][..]
    };
    head.push_str("\r\n");
    ensure!(head.len() <= MAX_HEAD, "request header limit");
    let mut request = head.into_bytes();
    request.extend_from_slice(body);
    Ok((host.to_owned(), request))
}
