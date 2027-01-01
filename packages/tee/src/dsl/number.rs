use anyhow::{Result, bail, ensure};
use num_bigint::BigInt;
use num_traits::{One, Signed, ToPrimitive, Zero};

use super::{Kind, Value};
use Kind::{Decimal, Int};

pub(crate) const UINT: Kind = Int(false, 256);
pub(crate) const TIME: Kind = Int(false, 64);

pub(crate) fn cast(s: &str) -> Option<Kind> {
    let width = s.strip_prefix("int").or_else(|| s.strip_prefix("uint"))?;
    if width.starts_with('0') || !width.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let bits: u16 = width.parse().ok()?;
    (bits <= 256 && bits.is_multiple_of(8)).then_some(Int(s.starts_with('i'), bits))
}

pub(super) fn negate_type(kind: Kind) -> Kind {
    if matches!(kind, Int(false, _)) {
        Int(true, 256)
    } else {
        kind
    }
}

pub(super) fn result_type(op: &str, x: Kind, y: Kind) -> Result<Kind> {
    if op == "**" {
        ensure!(
            matches!(x, Int(..)) && matches!(y, Int(false, _)),
            "invalid power"
        );
        return Ok(x);
    }
    if x == Decimal || y == Decimal {
        ensure!(op != "%", "decimal remainder");
        return Ok(Decimal);
    }
    let (Int(s, a), Int(t, b)) = (x, y) else {
        bail!("expected integers")
    };
    ensure!(s == t, "mixed integer signs");
    Ok(Int(s, a.max(b)))
}

#[derive(Debug, Clone)]
pub(crate) struct Number {
    pub kind: Kind,
    pub n: BigInt,
    pub d: BigInt,
}

impl Number {
    pub(super) fn checked(kind: Kind, n: BigInt) -> Result<Self> {
        match kind {
            Int(true, width) => {
                let bound = BigInt::one() << (width - 1);
                ensure!(n < bound && n >= -bound, "signed overflow");
            }
            Int(false, width) => ensure!(
                !n.is_negative() && n.bits() <= width.into(),
                "unsigned overflow"
            ),
            Decimal => ensure!(n.bits() <= 256, "decimal overflow"),
            _ => bail!("expected numeric type"),
        }
        Ok(Self {
            kind,
            n,
            d: BigInt::one(),
        })
    }

    fn fraction(mut n: BigInt, mut d: BigInt) -> Result<Self> {
        ensure!(!d.is_zero(), "division by zero");
        if d.is_negative() {
            n = -n;
            d = -d;
        }
        // Cross products can exceed 512 bits. Only bound the reduced value.
        let (mut a, mut b) = (n.abs(), d.clone());
        while !b.is_zero() {
            let r = a % &b;
            a = b;
            b = r;
        }
        n /= &a;
        d /= a;
        ensure!(n.bits() <= 256 && d.bits() <= 256, "decimal overflow");
        Ok(Self {
            kind: Decimal,
            n,
            d,
        })
    }

    fn decimal(source: &str) -> Result<Self> {
        fn digits(s: &str) -> bool {
            !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
        }
        let unsigned = source.strip_prefix('-').unwrap_or(source);
        let (mantissa, exponent) = if let Some((m, e)) = unsigned.split_once(['e', 'E']) {
            let exp = e.strip_prefix(['+', '-']).unwrap_or(e);
            ensure!(digits(exp), "invalid exponent");
            // An exponent larger than the response cannot cancel any mantissa digits.
            let power = exp.parse::<i64>().unwrap_or(i64::MAX).min(2_000_000);
            (m, if e.starts_with('-') { -power } else { power })
        } else {
            (unsigned, 0)
        };
        let (whole, fraction) = if let Some((a, b)) = mantissa.split_once('.') {
            ensure!(digits(b), "invalid fraction");
            (a, b)
        } else {
            (mantissa, "")
        };
        ensure!(digits(whole), "invalid decimal");
        let mut sig = Vec::new();
        let mut zeros = 0;
        for digit in whole.bytes().chain(fraction.bytes()) {
            if digit == b'0' {
                if !sig.is_empty() {
                    zeros += 1;
                }
            } else {
                ensure!(sig.len() + zeros < 155, "decimal magnitude");
                sig.resize(sig.len() + zeros, b'0');
                sig.push(digit);
                zeros = 0;
            }
        }
        if sig.is_empty() {
            return Self::checked(Decimal, BigInt::zero());
        }
        let places = fraction.len() as i64 - exponent - zeros as i64;
        ensure!(
            places <= 77 && sig.len() as i64 - places <= 78,
            "decimal precision or magnitude"
        );
        let mut n = BigInt::parse_bytes(&sig, 10).unwrap();
        if source.starts_with('-') {
            n = -n;
        }
        let scale = BigInt::from(10).pow(places.unsigned_abs() as u32);
        if places < 0 {
            Self::checked(Decimal, n * scale)
        } else {
            Self::fraction(n, scale)
        }
    }

    pub(super) fn unary(op: &str, a: &Value<'_>) -> Result<Self> {
        if op == "decimal" {
            return match a {
                Value::Raw(s) => Self::decimal(s),
                Value::Number(x) => Ok(Self {
                    kind: Decimal,
                    ..(**x).clone()
                }),
                _ => Self::decimal(a.string()?),
            };
        }
        let x = a.numeric()?;
        if op == "negate" {
            let kind = negate_type(x.kind);
            return if kind == Decimal {
                Ok(Self { n: -x.n, ..x })
            } else {
                Self::checked(kind, -x.n)
            };
        }
        let mut n = &x.n / &x.d;
        if op == "floor" || op == "ceil" {
            let rem = x.n % x.d;
            if op == "floor" && rem.is_negative() {
                n -= 1;
            }
            if op == "ceil" && rem.is_positive() {
                n += 1;
            }
            return Self::checked(x.kind, n);
        }
        let Some(kind) = cast(op) else {
            bail!("invalid cast")
        };
        ensure!(
            !matches!(kind, Int(false, _)) || !x.n.is_negative(),
            "negative unsigned cast"
        );
        Self::checked(kind, n)
    }

    pub(super) fn binary(op: &str, a: Self, b: Self) -> Result<Self> {
        let kind = result_type(op, a.kind, b.kind)?;
        if kind == Decimal {
            return match op {
                "*" => Self::fraction(a.n * b.n, a.d * b.d),
                "/" => Self::fraction(a.n * b.d, a.d * b.n),
                "+" => Self::fraction(a.n * &b.d + b.n * &a.d, a.d * b.d),
                "-" => Self::fraction(a.n * &b.d - b.n * &a.d, a.d * b.d),
                _ => bail!("invalid decimal operation"),
            };
        }
        ensure!(
            !matches!(op, "/" | "%") || !b.n.is_zero(),
            "division by zero"
        );
        let n = match op {
            "+" => a.n + b.n,
            "-" => a.n - b.n,
            "*" => a.n * b.n,
            "/" => a.n / b.n,
            "%" => a.n % b.n,
            "**" => {
                let Some(exp) = b.n.to_u8() else {
                    bail!("exponent exceeds 255")
                };
                ensure!(
                    a.n.bits().saturating_sub(1) * u64::from(exp) < 256,
                    "power overflow"
                );
                a.n.pow(u32::from(exp))
            }
            _ => bail!("invalid integer operation"),
        };
        Self::checked(kind, n)
    }
}

impl Value<'_> {
    pub(crate) fn numeric(&self) -> Result<Number> {
        match self {
            Value::Number(n) => Ok((**n).clone()),
            Value::Raw(s) => {
                ensure!(s.len() <= 79, "integer too long");
                let n: BigInt = s.parse()?;
                Number::checked(Int(n.is_negative(), 256), n)
            }
            _ => bail!("expected a number"),
        }
    }

    pub(crate) fn integer(&self) -> Result<Number> {
        let n = self.numeric()?;
        ensure!(n.kind != Decimal, "expected an integer");
        Ok(n)
    }

    pub(super) fn index(&self, length: usize) -> Result<usize> {
        let n = self.integer()?.n;
        ensure!(
            !n.is_negative() && n < BigInt::from(length),
            "index out of range"
        );
        Ok(n.to_usize().unwrap())
    }
}
