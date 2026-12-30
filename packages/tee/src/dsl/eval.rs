use super::{Expr, Kind, Number, Program, Value, cast, number};
use crate::{abi, policy::MAX_SIZE};
use anyhow::{Context, Result, bail, ensure};
use std::{collections::BTreeMap, sync::Arc};

pub(crate) struct Budget {
    steps: usize,
    bytes: usize,
    nesting: u8,
}

impl Budget {
    pub fn step(&mut self) -> Result<()> {
        self.steps = self.steps.checked_sub(1).context("program step limit")?;
        Ok(())
    }

    fn spend(&mut self, size: usize) -> Result<()> {
        if self.nesting != 0 {
            self.bytes = self.bytes.checked_sub(size).context("array byte limit")?;
        }
        Ok(())
    }

    fn reserve(&mut self, size: usize) -> Result<()> {
        ensure!(size <= MAX_SIZE, "string or byte sequence too large");
        self.spend(size)
    }

    fn charge(&mut self, value: &Value<'_>) -> Result<()> {
        match value {
            Value::Bytes(bytes) => self.reserve(bytes.len()),
            Value::Str(s) => self.reserve(s.len()),
            Value::Text(s) => self.reserve(s.len()),
            _ => Ok(()),
        }
    }
}

impl Value<'_> {
    pub(super) fn kind(&self) -> Result<Kind> {
        Ok(match self {
            Self::Raw(_) => self.numeric()?.kind,
            Self::Number(x) => x.kind,
            Self::Bool(_) => Kind::Bool,
            Self::Bytes(_) => Kind::Bytes,
            Self::Array(_) => Kind::Array,
            Self::Object(_) => Kind::Object,
            Self::Str(_) | Self::Text(_) => Kind::String,
            Self::Null => bail!("null operand"),
        })
    }

    fn field(&self, name: &str) -> Result<&Self> {
        self.object()?.get(name).context("missing field")
    }

    fn compare(&self, op: &str, b: &Self) -> Result<bool> {
        if matches!(op, "==" | "!=") {
            let equal = match self {
                Self::Str(_) | Self::Text(_) => Some(self.string()? == b.string()?),
                Self::Bool(x) => Some(*x == b.boolean()?),
                Self::Bytes(x) => {
                    let Self::Bytes(y) = b else {
                        bail!("expected bytes")
                    };
                    Some(x == y)
                }
                _ => None,
            };
            if let Some(equal) = equal {
                return Ok(equal == (op == "=="));
            }
        }
        let x = self.numeric()?;
        let y = b.numeric()?;
        let order = (x.n * y.d).cmp(&(y.n * x.d));
        Ok(match op {
            "==" => order.is_eq(),
            "!=" => order.is_ne(),
            "<" => order.is_lt(),
            "<=" => order.is_le(),
            ">" => order.is_gt(),
            ">=" => order.is_ge(),
            _ => bail!("invalid comparison"),
        })
    }
}

impl Program {
    pub fn evaluate<'a>(
        &'a self,
        root: Value<'a>,
        limits: crate::limits::ProgramLimits,
    ) -> Result<Evaluation<'a>> {
        let mut state = Evaluation {
            env: BTreeMap::from([("$", root)]),
            guards: &self.guards,
            budget: Budget {
                steps: limits.max_steps,
                bytes: limits.max_array_bytes,
                nesting: 0,
            },
            arrays: Vec::new(),
            payload: Vec::new(),
        };
        for (name, expr) in &self.bindings {
            let value = state.read(expr)?;
            state.env.insert(name, value);
        }
        let mut encoder = abi::Encoder::new(&self.schema, limits.max_payload_bytes)?;
        for (expr, field) in self.outputs.iter().zip(&self.schema) {
            let value = state.read(expr)?;
            encoder.push(&field.ty, &value, &mut state.budget)?;
        }
        state.payload = encoder.finish();
        Ok(state)
    }
}

pub(crate) struct Evaluation<'a> {
    env: BTreeMap<&'a str, Value<'a>>,
    guards: &'a [Expr],
    budget: Budget,
    arrays: Vec<Arc<Vec<Value<'a>>>>,
    payload: Vec<u8>,
}

impl Drop for Evaluation<'_> {
    fn drop(&mut self) {
        // A fold can build a chain of arrays much deeper than the input JSON.
        // Drop references in reverse construction order to bound stack use.
        self.env.clear();
        while self.arrays.pop().is_some() {}
    }
}

impl<'a> Evaluation<'a> {
    pub fn finish(mut self, observed_ms: u64) -> Result<Vec<u8>> {
        let time = Number::checked(number::TIME, observed_ms.into())?;
        self.env.insert("observedAtMs", Value::Number(time.into()));
        for guard in self.guards {
            ensure!(self.read(guard)?.boolean()?, "guard failed");
        }
        Ok(std::mem::take(&mut self.payload))
    }

    fn read(&mut self, expr: &'a Expr) -> Result<Value<'a>> {
        self.budget.step()?;
        let result = self.run(expr)?;
        ensure!(!matches!(result, Value::Null), "null operand");
        if matches!(result, Value::Text(_) | Value::Str(_)) {
            let s = result.string()?;
            ensure!(s.len() <= MAX_SIZE, "string too large");
        }
        Ok(result)
    }

    fn run(&mut self, expr: &'a Expr) -> Result<Value<'a>> {
        let op = expr.op.as_str();
        let args = &expr.args;
        if let Some(v) = &expr.literal {
            return Ok(v.clone());
        }
        if op == "ref" {
            return self
                .env
                .get(expr.names[0].as_str())
                .cloned()
                .context("undefined reference");
        }
        let a = self.read(&args[0])?;
        match op {
            "field" => return Ok(a.field(&expr.names[0])?.clone()),
            "index" => {
                let items = a.array()?;
                let index = self.read(&args[1])?.index(items.len())?;
                self.budget.step()?;
                return Ok(items[index].clone());
            }
            "!" => return Ok(Value::Bool(!a.boolean()?)),
            "&&" => return Ok(Value::Bool(a.boolean()? && self.read(&args[1])?.boolean()?)),
            "||" => return Ok(Value::Bool(a.boolean()? || self.read(&args[1])?.boolean()?)),
            "select_one" => {
                let items = a.array()?;
                ensure!(items.len() == 1, "expected exactly one element");
                self.budget.step()?;
                return Ok(items[0].clone());
            }
            "median" => return self.median(a.array()?),
            "find_one" => {
                let literal = self.read(&args[1])?;
                self.budget.nesting += 1;
                let mut found = None;
                for item in a.array()? {
                    self.budget.step()?;
                    let field = item.field(&expr.names[0])?;
                    self.budget.charge(field)?;
                    self.budget.charge(&literal)?;
                    if field.compare("==", &literal)? {
                        ensure!(found.is_none(), "multiple matches");
                        found = Some(item);
                    }
                }
                self.budget.nesting -= 1;
                return found.cloned().context("no match");
            }
            _ if expr.collection() => return self.collection(expr, a.array()?),
            _ => {}
        }
        let b = if args.len() > 1 {
            self.read(&args[1])?
        } else {
            Value::Null
        };
        let c = if args.len() > 2 {
            self.read(&args[2])?
        } else {
            Value::Null
        };
        if let ("decimal", Value::Raw(s)) = (op, &a) {
            self.budget.spend(s.len())?;
        } else {
            self.budget.charge(&a)?;
        }
        self.budget.charge(&b)?;
        let result = match op {
            "==" | "!=" | "<" | "<=" | ">" | ">=" => return Ok(Value::Bool(a.compare(op, &b)?)),
            "+" | "-" | "*" | "/" | "%" | "**" => Number::binary(op, a.numeric()?, b.numeric()?)?,
            "min" | "max" | "clamp" => {
                let (x, y) = (a.integer()?, b.integer()?);
                ensure!(x.kind == y.kind, "integer types differ");
                if op == "min" {
                    if x.n < y.n { x } else { y }
                } else if op == "max" {
                    if x.n > y.n { x } else { y }
                } else {
                    let z = c.integer()?;
                    ensure!(x.kind == z.kind && y.n <= z.n, "invalid clamp bounds");
                    if x.n < y.n {
                        y
                    } else if x.n > z.n {
                        z
                    } else {
                        x
                    }
                }
            }
            "floor" | "ceil" | "negate" | "decimal" => Number::unary(op, &a)?,
            _ if cast(op).is_some() => Number::unary(op, &a)?,
            _ => return self.string_call(op, a.string()?, &b, &c),
        };
        Ok(Value::Number(result.into()))
    }

    fn collection(&mut self, expr: &'a Expr, items: &[Value<'a>]) -> Result<Value<'a>> {
        let op = expr.op.as_str();
        let mut acc = if op == "fold" {
            self.read(&expr.args[1])?
        } else {
            Value::Null
        };
        let mut results = Vec::new();
        let mut found = None;
        self.budget.nesting += 1;
        for (i, item) in items.iter().enumerate() {
            self.budget.step()?;
            if op == "fold" {
                self.env.insert(&expr.names[0], acc.clone());
            }
            self.env.insert(expr.names.last().unwrap(), item.clone());
            let result = self.read(expr.args.last().unwrap())?;
            match op {
                "fold" => {
                    ensure!(acc.kind()? == result.kind()?, "fold changed type");
                    acc = result;
                }
                "map" => results.push(result),
                "filter" => {
                    if result.boolean()? {
                        results.push(item.clone());
                    }
                }
                "find_index" => {
                    if result.boolean()? {
                        ensure!(found.is_none(), "multiple matches");
                        found = Some(i);
                    }
                }
                _ => bail!("invalid collection"),
            }
        }
        self.budget.nesting -= 1;
        for name in &expr.names {
            self.env.remove(name.as_str());
        }
        match op {
            "fold" => Ok(acc),
            "find_index" => Ok(Value::Number(
                Number::checked(number::UINT, found.context("no match")?.into())?.into(),
            )),
            _ => {
                let array = Arc::new(results);
                self.arrays.push(array.clone());
                Ok(Value::Array(array))
            }
        }
    }

    fn median(&mut self, items: &[Value<'a>]) -> Result<Value<'a>> {
        ensure!(items.len() % 2 == 1, "expected odd length");
        let mut sorted: Vec<Number> = Vec::new();
        for item in items {
            self.budget.step()?;
            let x = item.integer()?;
            ensure!(
                sorted.first().is_none_or(|first| first.kind == x.kind),
                "mixed median types"
            );
            let mut i = sorted.len();
            while i > 0 {
                self.budget.step()?;
                if sorted[i - 1].n <= x.n {
                    break;
                }
                i -= 1;
            }
            sorted.insert(i, x);
        }
        Ok(Value::Number(sorted.swap_remove(sorted.len() / 2).into()))
    }

    fn string_call(
        &mut self,
        op: &str,
        s: &str,
        b: &Value<'_>,
        c: &Value<'_>,
    ) -> Result<Value<'a>> {
        let substring = match op {
            "trim" => s.trim_matches(|c: char| matches!(c, '\t'..='\r' | ' ')),
            "lower" | "upper" => {
                self.budget.reserve(s.len())?;
                let text = if op == "lower" {
                    s.to_ascii_lowercase()
                } else {
                    s.to_ascii_uppercase()
                };
                return Ok(Value::Text(text.into()));
            }
            "concat" => {
                let tail = b.string()?;
                self.budget.reserve(s.len() + tail.len())?;
                return Ok(Value::Text(format!("{s}{tail}").into()));
            }
            "prefix_strip" => s.strip_prefix(b.string()?).context("missing prefix")?,
            "suffix_strip" => s.strip_suffix(b.string()?).context("missing suffix")?,
            "slice" => {
                let first = b.index(s.len() + 1)?;
                let end = c.index(s.len() + 1)?;
                s.get(first..end).context("invalid UTF-8 boundaries")?
            }
            "split_at" => s
                .split(b.string()?)
                .nth(c.index(s.len() + 1)?)
                .context("missing split field")?,
            "hex_to_bytes" => {
                self.budget.reserve(s.len() / 2)?;
                return Ok(Value::Bytes(hex::decode(s)?.into()));
            }
            "parse_iso8601_ms" => {
                return Ok(Value::Number(
                    Number::checked(number::TIME, unix_ms(s)?.into())?.into(),
                ));
            }
            _ => bail!("unknown string function"),
        };
        self.budget.reserve(substring.len())?;
        Ok(Value::Text(substring.into()))
    }
}

fn unix_ms(s: &str) -> Result<u64> {
    ensure!(
        s.is_ascii()
            && matches!(s.len(), 20 | 24)
            && s.ends_with('Z')
            && &s[4..5] == "-"
            && &s[7..8] == "-"
            && &s[10..11] == "T"
            && &s[13..14] == ":"
            && &s[16..17] == ":",
        "expected UTC timestamp"
    );
    let part = |s: &str| -> Result<u64> {
        ensure!(s.bytes().all(|b| b.is_ascii_digit()), "invalid date digits");
        Ok(s.parse()?)
    };
    let year = part(&s[..4])?;
    let month = part(&s[5..7])? as usize;
    let day = part(&s[8..10])?;
    let hour = part(&s[11..13])?;
    let minute = part(&s[14..16])?;
    let second = part(&s[17..19])?;
    let ms = if s.len() == 24 {
        ensure!(s.as_bytes()[19] == b'.', "invalid milliseconds");
        part(&s[20..23])?
    } else {
        0
    };
    let leap = year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400));
    let months = [
        31,
        28 + u64::from(leap),
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    ensure!(
        year >= 1970
            && (1..=12).contains(&month)
            && (1..=months[month - 1]).contains(&day)
            && hour < 24
            && minute < 60
            && second < 60,
        "invalid UTC date"
    );
    let leaps = |y: u64| y / 4 - y / 100 + y / 400;
    let days = (year - 1970) * 365 + leaps(year - 1) - leaps(1969)
        + months[..month - 1].iter().sum::<u64>()
        + day
        - 1;
    Ok((((days * 24 + hour) * 60 + minute) * 60 + second) * 1000 + ms)
}
