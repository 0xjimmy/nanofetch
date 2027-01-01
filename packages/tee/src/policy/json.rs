//! One JSON reader for policy documents, POST bodies and origin responses.
//! Keep number tokens intact. A response number has no type until the DSL uses it.
use std::{collections::BTreeMap, sync::Arc};

use anyhow::{Context, Result, bail, ensure};

use super::{MAX_SAFE, MAX_SIZE};
use crate::dsl::Number;

pub(crate) type Fields<'a> = BTreeMap<String, Value<'a>>;

#[derive(Clone, Debug)]
pub(crate) enum Value<'a> {
    Null,
    Bool(bool),
    Raw(&'a str),
    Str(&'a str),
    Text(Arc<str>),
    Array(Arc<Vec<Self>>),
    Object(Arc<Fields<'a>>),
    Number(Arc<Number>),
    Bytes(Arc<[u8]>),
}

impl<'a> Value<'a> {
    pub fn string(&self) -> Result<&str> {
        match self {
            Self::Str(s) => Ok(s),
            Self::Text(s) => Ok(s),
            _ => bail!("expected a string"),
        }
    }

    pub fn literal(&self) -> Result<&str> {
        let s = self.string()?;
        ensure!(
            !s.contains("${") && !s.contains("{{"),
            "unresolved template"
        );
        Ok(s)
    }

    pub fn boolean(&self) -> Result<bool> {
        let Self::Bool(b) = self else {
            bail!("expected a Boolean")
        };
        Ok(*b)
    }

    pub fn array(&self) -> Result<&[Self]> {
        let Self::Array(a) = self else {
            bail!("expected an array")
        };
        Ok(a)
    }

    pub fn object(&self) -> Result<&Fields<'a>> {
        let Self::Object(o) = self else {
            bail!("expected an object")
        };
        Ok(o)
    }

    pub fn fields(&self, required: &[&str], optional: &[&str]) -> Result<&Fields<'a>> {
        let fields = self.object()?;
        for name in required {
            ensure!(fields.contains_key(*name), "missing field {name}");
        }
        for name in fields.keys() {
            ensure!(
                required.contains(&name.as_str()) || optional.contains(&name.as_str()),
                "unknown field"
            );
        }
        Ok(fields)
    }

    pub fn positive(&self, max: u64) -> Result<u64> {
        let Self::Raw(token) = self else {
            bail!("expected a positive integer")
        };
        let n = token.parse()?;
        ensure!((1..=max).contains(&n), "integer outside policy limits");
        Ok(n)
    }

    fn canonical(&self, out: &mut Vec<u8>) -> Result<()> {
        match self {
            Self::Bool(b) => serde_json::to_writer(out, b)?,
            Self::Raw(token) => out.extend_from_slice(token.as_bytes()),
            Self::Str(_) | Self::Text(_) => serde_json::to_writer(out, self.string()?)?,
            Self::Array(a) => {
                out.push(b'[');
                for (i, value) in a.iter().enumerate() {
                    if i != 0 {
                        out.push(b',');
                    }
                    value.canonical(out)?;
                }
                out.push(b']');
            }
            Self::Object(o) => {
                // RFC 8785 sorts by UTF-16 code unit, including for POST keys.
                let mut fields: Vec<_> = o.iter().collect();
                fields.sort_unstable_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
                out.push(b'{');
                for (i, (name, value)) in fields.into_iter().enumerate() {
                    if i != 0 {
                        out.push(b',');
                    }
                    serde_json::to_writer(&mut *out, name)?;
                    out.push(b':');
                    value.canonical(out)?;
                }
                out.push(b'}');
            }
            _ => bail!("invalid policy value"),
        }
        Ok(())
    }
}

pub(super) fn document(raw: &[u8], max_depth: u8) -> Result<(Value<'_>, Vec<u8>)> {
    ensure!(raw.len() <= MAX_SIZE, "document too large");
    let value = parse(raw, true, max_depth)?;
    let mut bytes = Vec::with_capacity(raw.len());
    value.canonical(&mut bytes)?;
    ensure!(bytes.len() <= MAX_SIZE, "canonical document too large");
    Ok((value, bytes))
}

pub(super) fn response(raw: &[u8], max_depth: u8) -> Result<Value<'_>> {
    parse(raw, false, max_depth)
}

fn parse(raw: &[u8], policy: bool, max_depth: u8) -> Result<Value<'_>> {
    let mut reader = Reader {
        rest: std::str::from_utf8(raw)?,
        policy,
        max_depth,
    };
    let result = reader.value(0)?;
    ensure!(whitespace(reader.rest).is_empty(), "trailing JSON input");
    Ok(result)
}

pub(crate) fn whitespace(s: &str) -> &str {
    s.trim_start_matches([' ', '\t', '\r', '\n'])
}

// The DSL also uses JSON string literals. Decode escapes before comparing keys.
pub(crate) fn quoted(source: &str) -> Result<(&str, &str)> {
    ensure!(source.starts_with('"'), "expected a JSON string");
    let mut escape = false;
    for (i, b) in source.bytes().enumerate().skip(1) {
        if escape {
            escape = false;
        } else if b == b'\\' {
            escape = true;
        } else if b == b'"' {
            return Ok(source.split_at(i + 1));
        }
    }
    bail!("unterminated JSON string")
}

struct Reader<'a> {
    rest: &'a str,
    policy: bool,
    max_depth: u8,
}

impl<'a> Reader<'a> {
    fn eat(&mut self, prefix: &str) -> bool {
        if let Some(s) = self.rest.strip_prefix(prefix) {
            self.rest = s;
            true
        } else {
            false
        }
    }

    fn string(&mut self) -> Result<&'a str> {
        let (token, rest) = quoted(self.rest)?;
        self.rest = rest;
        Ok(token)
    }

    fn digits(&mut self) -> Result<()> {
        let before = self.rest.len();
        self.rest = self.rest.trim_start_matches(|c: char| c.is_ascii_digit());
        ensure!(before != self.rest.len(), "expected digits");
        Ok(())
    }

    fn number(&mut self) -> Result<Value<'a>> {
        let start = self.rest;
        if !self.policy {
            self.eat("-");
        }
        if !self.eat("0") {
            self.digits()?;
        }
        if !self.policy {
            if self.eat(".") {
                self.digits()?;
            }
            if self.eat("e") || self.eat("E") {
                if !self.eat("-") {
                    self.eat("+");
                }
                self.digits()?;
            }
        }
        let token = &start[..start.len() - self.rest.len()];
        if self.policy {
            ensure!(token.parse::<u64>()? <= MAX_SAFE, "unsafe policy integer");
        }
        Ok(Value::Raw(token))
    }

    fn value(&mut self, depth: u8) -> Result<Value<'a>> {
        self.rest = whitespace(self.rest);
        match self.rest.as_bytes().first().context("missing JSON value")? {
            b'{' | b'[' => {
                ensure!(depth < self.max_depth, "JSON depth limit");
                let object = self.eat("{");
                let end = if object {
                    "}"
                } else {
                    self.eat("[");
                    "]"
                };
                let mut fields = Fields::new();
                let mut items = Vec::new();
                self.rest = whitespace(self.rest);
                if !self.eat(end) {
                    loop {
                        if object {
                            let key: String = serde_json::from_str(self.string()?)?;
                            ensure!(!fields.contains_key(&key), "duplicate JSON key");
                            self.rest = whitespace(self.rest);
                            ensure!(self.eat(":"), "expected colon");
                            fields.insert(key, self.value(depth + 1)?);
                        } else {
                            items.push(self.value(depth + 1)?);
                        }
                        self.rest = whitespace(self.rest);
                        if self.eat(end) {
                            break;
                        }
                        ensure!(self.eat(","), "expected comma");
                        self.rest = whitespace(self.rest);
                    }
                }
                if object {
                    Ok(Value::Object(Arc::new(fields)))
                } else {
                    Ok(Value::Array(Arc::new(items)))
                }
            }
            b'"' => {
                let token = self.string()?;
                if token.contains('\\') {
                    Ok(Value::Text(serde_json::from_str::<String>(token)?.into()))
                } else {
                    Ok(Value::Str(serde_json::from_str(token)?))
                }
            }
            b't' if self.eat("true") => Ok(Value::Bool(true)),
            b'f' if self.eat("false") => Ok(Value::Bool(false)),
            b'n' if !self.policy && self.eat("null") => Ok(Value::Null),
            _ => self.number(),
        }
    }
}
