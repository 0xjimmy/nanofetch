//! The command grammar only admits ASCII field names and safe unsigned
//! integers. Reject duplicates before serde_json can collapse them.
use crate::wire::MAX_SAFE;
use serde::{
    Deserialize, Deserializer,
    de::{Error, MapAccess, SeqAccess, Visitor},
};
use serde_json::Value;
use std::fmt;

struct Checked(Value);
struct Reader;
impl<'de> Deserialize<'de> for Checked {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        d.deserialize_any(Reader)
    }
}
impl<'de> Visitor<'de> for Reader {
    type Value = Checked;
    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("command value")
    }
    fn visit_str<E: Error>(self, v: &str) -> Result<Checked, E> {
        Ok(Checked(v.into()))
    }
    fn visit_bool<E: Error>(self, v: bool) -> Result<Checked, E> {
        Ok(Checked(v.into()))
    }
    fn visit_u64<E: Error>(self, v: u64) -> Result<Checked, E> {
        if v > MAX_SAFE {
            return Err(E::custom("unsafe integer"));
        }
        Ok(Checked(v.into()))
    }
    fn visit_map<M: MapAccess<'de>>(self, mut m: M) -> Result<Checked, M::Error> {
        let mut fields = serde_json::Map::new();
        while let Some(key) = m.next_key::<String>()? {
            if !key.is_ascii() || key.starts_with('$') || fields.contains_key(&key) {
                return Err(M::Error::custom("invalid key"));
            }
            fields.insert(key, m.next_value::<Checked>()?.0);
        }
        Ok(Checked(Value::Object(fields)))
    }
    fn visit_seq<S: SeqAccess<'de>>(self, mut s: S) -> Result<Checked, S::Error> {
        let mut a = Vec::new();
        while let Some(v) = s.next_element::<Checked>()? {
            a.push(v.0)
        }
        Ok(Checked(Value::Array(a)))
    }
}

pub(super) fn encode(bytes: &[u8]) -> serde_json::Result<Vec<u8>> {
    serde_json::to_vec(&serde_json::from_slice::<Checked>(bytes)?.0)
}

#[test]
fn strict_canonical_commands() {
    assert_eq!(
        encode(br#"{"z":true, "a":[1,"hi"]}"#).unwrap(),
        br#"{"a":[1,"hi"],"z":true}"#
    );
    for s in [r#"{"a":1,"\u0061":2}"#, r#"{"a":1e2}"#, r#"{"a":-1}"#] {
        assert!(encode(s.as_bytes()).is_err());
    }
}
