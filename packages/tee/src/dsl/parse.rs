use super::{Kind, Number, Value, number};
use crate::policy::json::{quoted, whitespace};
use anyhow::{Context, Result, bail, ensure};

pub(crate) fn identifier(s: &str) -> Result<&str> {
    ensure!(
        (1..=64).contains(&s.len())
            && !s.as_bytes()[0].is_ascii_digit()
            && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'),
        "invalid identifier"
    );
    Ok(s)
}

fn precedence(op: &str) -> u8 {
    match op {
        "||" => 1,
        "&&" => 2,
        "==" | "!=" => 3,
        "<" | ">" | "<=" | ">=" => 4,
        "+" | "-" => 5,
        "*" | "/" | "%" => 6,
        "**" => 7,
        _ => 0,
    }
}

#[derive(Clone, Copy)]
pub(super) enum Param {
    Any,
    String,
    Bool,
    Number,
    Integer,
    Array,
}
pub(super) fn signature(op: &str) -> Result<&'static [Param]> {
    use Param::*;
    Ok(match op {
        "trim" | "lower" | "upper" | "hex_to_bytes" | "parse_iso8601_ms" => &[String],
        "slice" => &[String, Integer, Integer],
        "split_at" => &[String, String, Integer],
        "prefix_strip" | "suffix_strip" | "concat" => &[String, String],
        "median" | "select_one" => &[Array],
        "find_one" | "map" => &[Array, Any],
        "filter" | "find_index" => &[Array, Bool],
        "fold" => &[Array, Any, Any],
        "min" | "max" => &[Integer, Integer],
        "clamp" => &[Integer, Integer, Integer],
        "decimal" => &[Any],
        "floor" | "ceil" => &[Number],
        _ if number::cast(op).is_some() => &[Number],
        _ => bail!("unknown function"),
    })
}

pub(super) struct Expr {
    pub op: String,
    pub args: Vec<Self>,
    pub names: Vec<String>,
    pub literal: Option<Value<'static>>,
    depth: u8,
}

impl Expr {
    fn node(op: &str, args: Vec<Self>, names: Vec<String>) -> Result<Self> {
        let depth = args.iter().map(|a| a.depth).max().unwrap_or(0) + 1;
        ensure!(depth <= 32, "expression tree exceeds depth 32");
        Ok(Self {
            op: op.to_owned(),
            args,
            names,
            literal: None,
            depth,
        })
    }

    fn literal(value: Value<'static>) -> Self {
        Self {
            op: "literal".into(),
            args: vec![],
            names: vec![],
            literal: Some(value),
            depth: 1,
        }
    }

    pub fn collection(&self) -> bool {
        matches!(self.op.as_str(), "map" | "filter" | "find_index" | "fold")
    }

    pub fn parse(source: &Value<'_>, max_depth: u8) -> Result<Self> {
        let mut parser = Parser {
            rest: source.literal()?,
            token: "",
            max_depth,
        };
        parser.advance()?;
        let expr = parser.expr(1, 1)?;
        ensure!(expr.depth <= max_depth, "expression depth limit");
        ensure!(parser.token.is_empty(), "trailing expression input");
        Ok(expr)
    }
}

struct Parser<'a> {
    rest: &'a str,
    token: &'a str,
    max_depth: u8,
}

impl<'a> Parser<'a> {
    fn advance(&mut self) -> Result<&'a str> {
        let previous = self.token;
        let s = whitespace(self.rest);
        let length = match s.as_bytes().first() {
            None => 0,
            Some(b'"') => quoted(s)?.0.len(),
            Some(b'0') => 1,
            Some(b'1'..=b'9') => s.bytes().take_while(u8::is_ascii_digit).count(),
            Some(b'a'..=b'z' | b'A'..=b'Z' | b'_') => s
                .bytes()
                .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_')
                .count(),
            _ if matches!(
                s.get(..2),
                Some("=>" | "**" | "==" | "!=" | "<=" | ">=" | "&&" | "||")
            ) =>
            {
                2
            }
            Some(b) if b".$()[],!*%/+<>-".contains(b) => 1,
            _ => bail!("invalid expression token"),
        };
        (self.token, self.rest) = s.split_at(length);
        Ok(previous)
    }

    fn take(&mut self, token: &str) -> Result<()> {
        ensure!(self.token == token, "expected {token}");
        self.advance()?;
        Ok(())
    }

    fn name(&mut self) -> Result<String> {
        Ok(identifier(self.advance()?)?.into())
    }

    fn call(&mut self, op: &str, depth: u8) -> Result<Expr> {
        let params = signature(op)?;
        self.take("(")?;
        let mut args = Vec::new();
        let mut names = Vec::new();
        for i in 0..params.len() {
            if i != 0 {
                self.take(",")?;
            }
            match (op, i) {
                ("map" | "filter" | "find_index", 1) => {
                    names.push(self.name()?);
                    self.take("=>")?;
                }
                ("fold", 2) => {
                    self.take("(")?;
                    names.push(self.name()?);
                    self.take(",")?;
                    names.push(self.name()?);
                    self.take(")")?;
                    self.take("=>")?;
                }
                ("find_one", 1) => {
                    names.push(self.name()?);
                    self.take("==")?;
                }
                _ => {}
            }
            args.push(self.expr(depth + 1, 1)?);
        }
        self.take(")")?;
        if op == "find_one" {
            ensure!(args[1].literal.is_some(), "expected literal");
        }
        if op == "split_at" {
            ensure!(
                !args[1]
                    .literal
                    .as_ref()
                    .context("expected literal delimiter")?
                    .string()?
                    .is_empty(),
                "empty delimiter"
            );
        }
        Expr::node(op, args, names)
    }

    fn expr(&mut self, depth: u8, min: u8) -> Result<Expr> {
        ensure!(depth <= self.max_depth, "expression nesting limit");
        let token = self.advance()?;
        let mut left = match token {
            "(" => {
                let x = self.expr(depth + 1, 1)?;
                self.take(")")?;
                x
            }
            "!" | "-" => Expr::node(
                if token == "-" { "negate" } else { "!" },
                vec![self.expr(depth + 1, 8)?],
                vec![],
            )?,
            "true" | "false" => Expr::literal(Value::Bool(token == "true")),
            _ if token.starts_with('"') => {
                Expr::literal(Value::Text(serde_json::from_str::<String>(token)?.into()))
            }
            _ if token.starts_with(|c: char| c.is_ascii_digit()) => {
                ensure!(token.len() <= 78, "integer literal too long");
                let n = Number::checked(Kind::Int(false, 256), token.parse()?)?;
                Expr::literal(Value::Number(n.into()))
            }
            _ => {
                if token != "$" {
                    identifier(token)?;
                }
                if self.token == "(" {
                    self.call(token, depth)?
                } else {
                    Expr::node("ref", vec![], vec![token.into()])?
                }
            }
        };
        loop {
            left = match self.token {
                "." => {
                    self.advance()?;
                    Expr::node("field", vec![left], vec![self.name()?])?
                }
                "[" => {
                    self.advance()?;
                    let index = self.expr(depth + 1, 1)?;
                    self.take("]")?;
                    Expr::node("index", vec![left, index], vec![])?
                }
                op => {
                    let priority = precedence(op);
                    if priority < min {
                        return Ok(left);
                    }
                    self.advance()?;
                    let rhs = self.expr(depth + 1, priority + u8::from(op != "**"))?;
                    Expr::node(op, vec![left, rhs], vec![])?
                }
            };
        }
    }
}
