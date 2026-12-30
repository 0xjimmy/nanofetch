//! Compile all expressions, including guards and branches that may never run.
mod eval;
mod number;
mod parse;

use crate::{
    abi::{self, Field, Type},
    policy::json::Value,
};
use anyhow::{Result, ensure};
pub(crate) use eval::{Budget, Evaluation};
pub(crate) use number::{Number, cast};
pub(crate) use parse::identifier;
use parse::{Expr, Param, signature};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Kind {
    Unknown,
    /// Signed flag and width in bits.
    Int(bool, u16),
    Decimal,
    Bool,
    String,
    Bytes,
    Object,
    Array,
}

#[derive(Clone, Copy)]
struct Ty {
    base: Kind,
    dimensions: usize,
}

impl From<Kind> for Ty {
    fn from(base: Kind) -> Self {
        Self {
            base,
            dimensions: 0,
        }
    }
}

impl Ty {
    fn kind(self) -> Kind {
        if self.dimensions > 0 {
            Kind::Array
        } else {
            self.base
        }
    }

    fn element(self) -> Result<Self> {
        self.expect(Param::Array)?;
        Ok(Self {
            dimensions: self.dimensions.saturating_sub(1),
            ..self
        })
    }

    fn array(self) -> Self {
        Self {
            dimensions: self.dimensions + 1,
            ..self
        }
    }

    fn expect(self, expected: Param) -> Result<()> {
        use Kind::*;
        let valid = matches!(
            (self.kind(), expected),
            (Unknown, _)
                | (_, Param::Any)
                | (String, Param::String)
                | (Bool, Param::Bool)
                | (Array, Param::Array)
                | (Int(..), Param::Integer | Param::Number)
                | (Decimal, Param::Number)
        );
        ensure!(valid, "unexpected expression type");
        Ok(())
    }

    fn matches(self, other: Self) -> Result<()> {
        let common = self.dimensions.min(other.dimensions);
        ensure!(
            (common == self.dimensions && self.base == Kind::Unknown)
                || (common == other.dimensions && other.base == Kind::Unknown)
                || (self.dimensions == other.dimensions && self.base == other.base),
            "incompatible types"
        );
        Ok(())
    }

    fn output(self, ty: &Type) -> Result<()> {
        if self.kind() == Kind::Unknown {
            return Ok(());
        }
        match ty {
            Type::Array(item, _) => self.element()?.output(item),
            Type::Tuple(_) => self.matches(Kind::Object.into()),
            Type::Address | Type::Bytes32 => self.matches(Kind::Bytes.into()),
            Type::Scalar(kind) => self.matches((*kind).into()),
        }
    }
}

pub(crate) struct Program {
    bindings: Vec<(String, Expr)>,
    outputs: Vec<Expr>,
    schema: Vec<Field>,
    guards: Vec<Expr>,
}

fn reserved(name: &str) -> bool {
    matches!(name, "true" | "false" | "observedAtMs")
}

impl Program {
    pub fn signature(&self) -> String {
        abi::signature(&self.schema)
    }

    pub fn compile(value: &Value<'_>, max_depth: u8) -> Result<Self> {
        let fields = value.fields(&["dslVersion", "bindings", "requires", "outputs"], &[])?;
        fields["dslVersion"].positive(1)?;
        let bindings = fields["bindings"].object()?;
        let names: BTreeSet<_> = bindings.keys().map(String::as_str).collect();
        let compile = |source: &Value<'_>, guard| -> Result<_> {
            let expr = Expr::parse(source, max_depth)?;
            let mut deps = BTreeSet::new();
            expr.dependencies(&names, &mut BTreeSet::new(), guard, &mut deps)?;
            Ok((expr, deps))
        };
        let mut pending = BTreeMap::new();
        let mut edges: BTreeMap<String, Vec<&str>> = BTreeMap::new();
        let mut ready = BTreeSet::new();
        for (name, source) in bindings {
            ensure!(!reserved(identifier(name)?), "reserved binding");
            let (expr, deps) = compile(source, false)?;
            if deps.is_empty() {
                ready.insert(name.as_str());
            }
            pending.insert(name.as_str(), (expr, deps.len()));
            for dep in deps {
                edges.entry(dep).or_default().push(name);
            }
        }
        let mut ordered = Vec::new();
        let mut types = BTreeMap::new();
        while let Some(name) = ready.pop_first() {
            let (expr, _) = pending.remove(name).unwrap();
            let ty = expr.infer(&mut types)?;
            types.insert(name.to_owned(), ty);
            ordered.push((name.to_owned(), expr));
            for next in edges.remove(name).unwrap_or_default() {
                let (_, remaining) = pending.get_mut(next).unwrap();
                *remaining -= 1;
                if *remaining == 0 {
                    ready.insert(next);
                }
            }
        }
        ensure!(pending.is_empty(), "binding cycle");
        let schema = abi::fields(&fields["outputs"], true)?;
        let mut outputs = Vec::new();
        for (f, entry) in schema.iter().zip(fields["outputs"].array()?) {
            let (expr, _) = compile(&entry.object()?["expr"], false)?;
            expr.infer(&mut types)?.output(&f.ty)?;
            outputs.push(expr);
        }
        types.insert("observedAtMs".into(), number::TIME.into());
        let mut guards = Vec::new();
        for source in fields["requires"].array()? {
            let (expr, _) = compile(source, true)?;
            expr.infer(&mut types)?.expect(Param::Bool)?;
            guards.push(expr);
        }
        Ok(Self {
            bindings: ordered,
            outputs,
            schema,
            guards,
        })
    }
}

impl Expr {
    fn dependencies<'a>(
        &'a self,
        bindings: &BTreeSet<&str>,
        locals: &mut BTreeSet<&'a str>,
        guard: bool,
        deps: &mut BTreeSet<String>,
    ) -> Result<()> {
        if self.op == "ref" {
            let name = self.names[0].as_str();
            if bindings.contains(name) {
                deps.insert(name.into());
            } else {
                ensure!(
                    name == "$" || locals.contains(name) || (guard && name == "observedAtMs"),
                    "undefined reference"
                );
            }
        }
        for (i, arg) in self.args.iter().enumerate() {
            if self.collection() && i + 1 == self.args.len() {
                for name in &self.names {
                    ensure!(
                        !reserved(name) && !bindings.contains(name.as_str()) && locals.insert(name),
                        "invalid local name"
                    );
                }
                arg.dependencies(bindings, locals, guard, deps)?;
                for name in &self.names {
                    locals.remove(name.as_str());
                }
            } else {
                arg.dependencies(bindings, locals, guard, deps)?;
            }
        }
        Ok(())
    }

    fn infer(&self, env: &mut BTreeMap<String, Ty>) -> Result<Ty> {
        use Kind::*;
        let op = self.op.as_str();
        if let Some(literal) = &self.literal {
            return Ok(literal.kind()?.into());
        }
        if op == "ref" {
            return Ok(env.get(&self.names[0]).copied().unwrap_or(Unknown.into()));
        }
        let mut args = [Ty::from(Unknown); 3];
        for (i, arg) in self.args.iter().enumerate() {
            if self.collection() && i + 1 == self.args.len() {
                if op == "fold" {
                    env.insert(self.names[0].clone(), args[1]);
                }
                env.insert(self.names.last().unwrap().clone(), args[0].element()?);
            }
            args[i] = arg.infer(env)?;
        }
        if self.collection() {
            for name in &self.names {
                env.remove(name);
            }
        }
        let [a, b, c] = args;
        let (x, y) = (a.kind(), b.kind());
        let result = match op {
            "field" => {
                a.matches(Object.into())?;
                Unknown
            }
            "index" => {
                b.expect(Param::Integer)?;
                return a.element();
            }
            "!" | "&&" | "||" => {
                a.expect(Param::Bool)?;
                b.expect(Param::Bool)?;
                Bool
            }
            "negate" => {
                a.expect(Param::Number)?;
                number::negate_type(x)
            }
            "==" | "!=" => {
                ensure!(x != Array && y != Array, "expected scalar");
                if x != Unknown && y != Unknown && x != y {
                    a.expect(Param::Number)?;
                    b.expect(Param::Number)?;
                }
                Bool
            }
            "<" | "<=" | ">" | ">=" => {
                a.expect(Param::Number)?;
                b.expect(Param::Number)?;
                Bool
            }
            "+" | "-" | "*" | "/" | "%" | "**" => {
                for t in [a, b] {
                    t.expect(if matches!(op, "%" | "**") {
                        Param::Integer
                    } else {
                        Param::Number
                    })?;
                }
                ensure!(
                    op != "**" || matches!(y, Unknown | Int(false, _)),
                    "expected unsigned exponent"
                );
                if x == Unknown || y == Unknown {
                    Unknown
                } else {
                    number::result_type(op, x, y)?
                }
            }
            _ => {
                for (ty, expected) in args.into_iter().zip(signature(op)?) {
                    ty.expect(*expected)?;
                }
                match op {
                    "decimal" => {
                        if x != String {
                            a.expect(Param::Number)?;
                        }
                        Decimal
                    }
                    "floor" | "ceil" => x,
                    "min" | "max" | "clamp" => {
                        let known = args.into_iter().find(|t| t.kind() != Unknown).unwrap_or(a);
                        for t in args {
                            t.matches(known)?;
                        }
                        return Ok(known);
                    }
                    "map" => return Ok(b.array()),
                    "filter" => return Ok(a.element()?.array()),
                    "fold" => {
                        c.matches(b)?;
                        return Ok(b);
                    }
                    "find_index" => number::UINT,
                    "select_one" => return a.element(),
                    "find_one" => {
                        a.element()?.matches(Object.into())?;
                        Unknown
                    }
                    "median" => {
                        let t = a.element()?;
                        t.expect(Param::Integer)?;
                        return Ok(t);
                    }
                    "parse_iso8601_ms" => number::TIME,
                    "hex_to_bytes" => Bytes,
                    _ => cast(op).unwrap_or(String),
                }
            }
        };
        Ok(result.into())
    }
}
