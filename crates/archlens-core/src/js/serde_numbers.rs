use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Number, Value};

// ---- Serde helpers for the mirrored models ----

/// A double as `JSON.stringify` prints it: no fraction on an integral value, null if not finite.
pub(crate) fn json_number(x: f64) -> Value {
    if x.fract() == 0.0 && x.abs() < 9.0e18 {
        Value::Number(Number::from(x as i64))
    } else {
        Number::from_f64(x).map_or(Value::Null, Value::Number)
    }
}

/// Numbers, and containers of numbers, that serialize without a `.0` on integral values.
pub trait JsNumbers {
    fn to_json(&self) -> Value;
}

impl JsNumbers for f64 {
    fn to_json(&self) -> Value {
        json_number(*self)
    }
}

impl<T: JsNumbers> JsNumbers for Option<T> {
    fn to_json(&self) -> Value {
        self.as_ref().map_or(Value::Null, JsNumbers::to_json)
    }
}

impl<T: JsNumbers> JsNumbers for Vec<T> {
    fn to_json(&self) -> Value {
        Value::Array(self.iter().map(JsNumbers::to_json).collect())
    }
}

impl<T: JsNumbers> JsNumbers for indexmap::IndexMap<String, T> {
    fn to_json(&self) -> Value {
        Value::Object(self.iter().map(|(k, v)| (k.clone(), v.to_json())).collect())
    }
}

/// `#[serde(serialize_with)]` for every `f64` field of a model.
pub fn serialize_numbers<T: JsNumbers, S: Serializer>(value: &T, s: S) -> Result<S::Ok, S::Error> {
    value.to_json().serialize(s)
}

/// `#[serde(default, deserialize_with)]` for an optional field whose `null` differs from absent.
pub fn deserialize_present<'de, T: Deserialize<'de>, D: Deserializer<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}
