//! Strict bounded finite JSON decoder rejecting duplicate decoded keys.

use serde::de::{DeserializeSeed, Error, MapAccess, SeqAccess, Visitor};
use serde_json::Value;

/// Maximum JSON nesting depth accepted by [`decode_strict_json`].
pub const MAX_JSON_DEPTH: usize = 64;

/// Failure returned when strict JSON decoding rejects malformed, overly deep,
/// non-finite, trailing, or duplicate-key payloads.
#[derive(Debug, thiserror::Error)]
#[error("strict JSON decode failed: {0}")]
pub struct JsonError(#[from] serde_json::Error);

/// Decode UTF-8 JSON bytes while rejecting duplicate decoded object keys,
/// nesting deeper than [`MAX_JSON_DEPTH`], non-finite numbers, and trailing
/// bytes.
pub fn decode_strict_json(bytes: &[u8]) -> Result<Value, JsonError> {
    struct Seed(usize);
    impl<'de> DeserializeSeed<'de> for Seed {
        type Value = Value;
        fn deserialize<D: serde::Deserializer<'de>>(self, d: D) -> Result<Value, D::Error> {
            if self.0 > MAX_JSON_DEPTH {
                return Err(D::Error::custom("JSON depth"));
            }
            d.deserialize_any(self)
        }
    }
    impl<'de> Visitor<'de> for Seed {
        type Value = Value;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("bounded finite JSON")
        }
        fn visit_bool<E: Error>(self, v: bool) -> Result<Value, E> {
            Ok(Value::Bool(v))
        }
        fn visit_i64<E: Error>(self, v: i64) -> Result<Value, E> {
            Ok(Value::from(v))
        }
        fn visit_u64<E: Error>(self, v: u64) -> Result<Value, E> {
            Ok(Value::from(v))
        }
        fn visit_f64<E: Error>(self, v: f64) -> Result<Value, E> {
            serde_json::Number::from_f64(v)
                .map(Value::Number)
                .ok_or_else(|| E::custom("finite JSON"))
        }
        fn visit_str<E: Error>(self, v: &str) -> Result<Value, E> {
            Ok(Value::String(v.into()))
        }
        fn visit_string<E: Error>(self, v: String) -> Result<Value, E> {
            Ok(Value::String(v))
        }
        fn visit_unit<E: Error>(self) -> Result<Value, E> {
            Ok(Value::Null)
        }
        fn visit_none<E: Error>(self) -> Result<Value, E> {
            Ok(Value::Null)
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut a: A) -> Result<Value, A::Error> {
            let mut out = Vec::new();
            while let Some(v) = a.next_element_seed(Seed(self.0 + 1))? {
                out.push(v);
            }
            Ok(Value::Array(out))
        }
        fn visit_map<A: MapAccess<'de>>(self, mut a: A) -> Result<Value, A::Error> {
            let mut out = serde_json::Map::new();
            while let Some(key) = a.next_key::<String>()? {
                if out.contains_key(&key) {
                    return Err(A::Error::custom("duplicate JSON key"));
                }
                out.insert(key, a.next_value_seed(Seed(self.0 + 1))?);
            }
            Ok(Value::Object(out))
        }
    }
    let mut d = serde_json::Deserializer::from_slice(bytes);
    let v = Seed(0).deserialize(&mut d)?;
    d.end()?;
    Ok(v)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_duplicate_escaped_keys_and_trailing_bytes() {
        assert!(decode_strict_json(br#"{"x":1,"\u0078":2}"#).is_err());
        assert!(decode_strict_json(br#"{"x":1} trailing"#).is_err());
        assert_eq!(decode_strict_json(br#"{"x":1}"#).unwrap()["x"], 1);
    }
}
