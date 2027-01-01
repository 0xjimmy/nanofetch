//! Encode one Solidity struct. Dynamic offsets are relative to each tuple
//! or to the first element after a dynamic array's length word.
use crate::dsl::{Budget, Kind, cast, identifier};
use crate::policy::{MAX_SAFE, MAX_SIZE, json::Value};
use anyhow::{Context, Result, bail, ensure};
use num_traits::Signed;
use std::collections::BTreeSet;

pub(crate) struct Field {
    pub name: String,
    pub ty: Type,
}

pub(crate) enum Type {
    Scalar(Kind),
    Address,
    Bytes32,
    Array(Box<Self>, Option<u64>),
    Tuple(Vec<Field>),
}

pub(crate) fn fields(value: &Value<'_>, outputs: bool) -> Result<Vec<Field>> {
    let entries = value.array()?;
    ensure!(!entries.is_empty(), "empty ABI tuple");
    let mut names = BTreeSet::new();
    let keys: &[&str] = if outputs {
        &["name", "type", "expr"]
    } else {
        &["name", "type"]
    };
    entries
        .iter()
        .map(|entry| {
            let obj = entry.fields(keys, &[])?;
            let name = identifier(obj["name"].string()?)?;
            ensure!(names.insert(name), "duplicate ABI field");
            Ok(Field {
                name: name.into(),
                ty: Type::parse(&obj["type"])?,
            })
        })
        .collect()
}

pub(crate) fn signature(fields: &[Field]) -> String {
    let parts: Vec<_> = fields.iter().map(|f| f.ty.signature()).collect();
    format!("({})", parts.join(","))
}

impl Type {
    fn parse(value: &Value<'_>) -> Result<Self> {
        if let Ok(s) = value.string() {
            return Ok(match s {
                "address" => Self::Address,
                "bytes32" => Self::Bytes32,
                "bool" => Self::Scalar(Kind::Bool),
                "bytes" => Self::Scalar(Kind::Bytes),
                "string" => Self::Scalar(Kind::String),
                _ => Self::Scalar(cast(s).context("invalid ABI type")?),
            });
        }
        if value.object()?.contains_key("array") {
            let obj = value.fields(&["array"], &["length"])?;
            let length = obj
                .get("length")
                .map(|v| v.positive(MAX_SAFE))
                .transpose()?;
            Ok(Self::Array(Box::new(Self::parse(&obj["array"])?), length))
        } else {
            let obj = value.fields(&["tuple"], &[])?;
            Ok(Self::Tuple(fields(&obj["tuple"], false)?))
        }
    }

    fn signature(&self) -> String {
        match self {
            Self::Scalar(Kind::Bool) => "bool".into(),
            Self::Scalar(Kind::String) => "string".into(),
            Self::Scalar(Kind::Bytes) => "bytes".into(),
            Self::Scalar(Kind::Int(s, bits)) => format!("{}int{bits}", if *s { "" } else { "u" }),
            Self::Scalar(_) => unreachable!(),
            Self::Address => "address".into(),
            Self::Bytes32 => "bytes32".into(),
            Self::Array(item, n) => format!(
                "{}[{}]",
                item.signature(),
                n.map(|n| n.to_string()).unwrap_or_default()
            ),
            Self::Tuple(fields) => signature(fields),
        }
    }

    // None denotes a dynamic type. Saturate huge fixed lengths so an empty
    // dynamic array can still contain a type larger than the payload limit.
    fn static_size(&self) -> Option<usize> {
        match self {
            Self::Scalar(Kind::String | Kind::Bytes) | Self::Array(_, None) => None,
            Self::Array(item, Some(n)) => Some(
                item.static_size()?
                    .saturating_mul(usize::try_from(*n).unwrap_or(usize::MAX)),
            ),
            Self::Tuple(fields) => fields.iter().try_fold(0usize, |sum, f| {
                Some(sum.saturating_add(f.ty.static_size()?))
            }),
            _ => Some(32),
        }
    }
}

pub(crate) struct Encoder {
    out: Vec<u8>,
    base: usize,
    pos: usize,
    limit: usize,
}

impl Encoder {
    pub fn new(schema: &[Field], limit: usize) -> Result<Self> {
        let mut encoder = Self {
            out: Vec::new(),
            limit,
            base: 0,
            pos: 0,
        };
        if schema.iter().any(|f| f.ty.static_size().is_none()) {
            encoder.append_word(32)?;
        }
        encoder.base = encoder.allocate(head_size(schema.iter().map(|f| &f.ty)))?;
        encoder.pos = encoder.base;
        Ok(encoder)
    }

    pub fn push(&mut self, ty: &Type, value: &Value<'_>, budget: &mut Budget) -> Result<()> {
        self.pos = self.element(ty, value, self.base, self.pos, budget)?;
        Ok(())
    }

    pub fn finish(self) -> Vec<u8> {
        self.out
    }

    fn allocate(&mut self, n: usize) -> Result<usize> {
        let offset = self.out.len();
        ensure!(n <= self.limit - offset, "ABI payload too large");
        self.out.resize(offset + n, 0);
        Ok(offset)
    }

    fn word(&mut self, pos: usize, n: usize) {
        self.out[pos + 24..pos + 32].copy_from_slice(&(n as u64).to_be_bytes());
    }

    fn append_word(&mut self, n: usize) -> Result<()> {
        let pos = self.allocate(32)?;
        self.word(pos, n);
        Ok(())
    }

    fn element(
        &mut self,
        ty: &Type,
        value: &Value<'_>,
        base: usize,
        pos: usize,
        budget: &mut Budget,
    ) -> Result<usize> {
        if let Some(size) = ty.static_size() {
            self.write(ty, value, pos, budget)?;
            Ok(pos + size)
        } else {
            self.word(pos, self.out.len() - base);
            self.write(ty, value, self.out.len(), budget)?;
            Ok(pos + 32)
        }
    }

    fn sequence<'a, 'b: 'a>(
        &mut self,
        items: impl Iterator<Item = (&'a Type, &'a Value<'b>)> + Clone,
        base: usize,
        budget: &mut Budget,
    ) -> Result<()> {
        // A static sequence already occupies part of its parent's head.
        // Dynamic sequences start at the current end of the buffer.
        if base == self.out.len() {
            self.allocate(head_size(items.clone().map(|(ty, _)| ty)))?;
        }
        let mut pos = base;
        for (ty, value) in items {
            budget.step()?;
            pos = self.element(ty, value, base, pos, budget)?;
        }
        Ok(())
    }

    fn data(&mut self, bytes: &[u8]) -> Result<()> {
        self.append_word(bytes.len())?;
        let offset = self.allocate(bytes.len().next_multiple_of(32))?;
        self.out[offset..offset + bytes.len()].copy_from_slice(bytes);
        Ok(())
    }

    fn write(
        &mut self,
        ty: &Type,
        value: &Value<'_>,
        pos: usize,
        budget: &mut Budget,
    ) -> Result<()> {
        match ty {
            Type::Scalar(Kind::Bool) => self.word(pos, usize::from(value.boolean()?)),
            Type::Scalar(Kind::String) => self.data(value.string()?.as_bytes())?,
            Type::Scalar(Kind::Bytes) | Type::Bytes32 | Type::Address => {
                let Value::Bytes(bytes) = value else {
                    bail!("expected bytes")
                };
                match ty {
                    Type::Scalar(_) => self.data(bytes)?,
                    _ => {
                        let n = if matches!(ty, Type::Address) { 20 } else { 32 };
                        ensure!(bytes.len() == n, "wrong byte length");
                        self.out[pos + 32 - n..pos + 32].copy_from_slice(bytes);
                    }
                }
            }
            Type::Scalar(kind) => {
                let x = value.integer()?;
                ensure!(*kind == x.kind, "wrong integer type");
                let word = &mut self.out[pos..pos + 32];
                let bytes = if x.n.is_negative() {
                    word.fill(255);
                    x.n.to_signed_bytes_be()
                } else {
                    x.n.to_bytes_be().1
                };
                word[32 - bytes.len()..].copy_from_slice(&bytes);
            }
            Type::Array(item, n) => {
                let items = value.array()?;
                ensure!(items.len() <= MAX_SIZE / 32, "too many array elements");
                if let Some(n) = n {
                    ensure!(*n == items.len() as u64, "wrong fixed length");
                } else {
                    self.append_word(items.len())?;
                }
                let base = if n.is_none() { pos + 32 } else { pos };
                self.sequence(items.iter().map(|v| (item.as_ref(), v)), base, budget)?;
            }
            Type::Tuple(fields) => {
                let obj = value.object()?;
                ensure!(
                    fields.len() == obj.len() && fields.iter().all(|f| obj.contains_key(&f.name)),
                    "tuple field mismatch"
                );
                self.sequence(fields.iter().map(|f| (&f.ty, &obj[&f.name])), pos, budget)?;
            }
        }
        Ok(())
    }
}

fn head_size<'a>(types: impl Iterator<Item = &'a Type>) -> usize {
    types.fold(0usize, |sum, ty| {
        sum.saturating_add(ty.static_size().unwrap_or(32))
    })
}
