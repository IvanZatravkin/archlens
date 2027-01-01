//! Mirrors `src/decision/evaluate.ts`: evaluates the bounded expression IR, never source text.
//! Unknowns stay unknown; they are not coerced to false.
//! @feature decision-and-execution-analysis

use indexmap::IndexMap;
use serde_json::Value as Json;

use archlens_core::js::{as_javascript, object_entries};
use archlens_core::model::{CallBinding, DecisionExpression, FlowFunction};

// @topic decision-gate-extraction
/// What is known about a runtime value. `evaluate.ts` calls this `Value`.
#[derive(Clone, Debug, PartialEq)]
pub enum DecisionValue {
    Unknown {
        reason: String,
    },
    Undefined,
    /// A string, number, boolean or null.
    Scalar(Json),
    Object {
        fields: IndexMap<String, DecisionValue>,
        /// What any field not listed is; absent when the listed fields are all there are.
        unknown_fields: Option<Box<DecisionValue>>,
    },
}

// @topic decision-gate-extraction
pub fn unknown(reason: impl Into<String>) -> DecisionValue {
    DecisionValue::Unknown {
        reason: reason.into(),
    }
}

/// The properties a plain object inherits: reading one from a captured object is not `undefined`.
const INHERITED: [&str; 12] = [
    "constructor",
    "__defineGetter__",
    "__defineSetter__",
    "hasOwnProperty",
    "__lookupGetter__",
    "__lookupSetter__",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "toString",
    "valueOf",
    "__proto__",
    "toLocaleString",
];

const MAX_DEPTH: u32 = 32;

// @topic decision-gate-extraction
/// `None` when truthiness is not known.
pub fn truth(value: &DecisionValue) -> Option<bool> {
    match value {
        DecisionValue::Unknown { .. } => None,
        DecisionValue::Undefined => Some(false),
        DecisionValue::Object { .. } => Some(true),
        DecisionValue::Scalar(scalar) => Some(match scalar {
            Json::Null => false,
            Json::Bool(b) => *b,
            Json::Number(n) => n.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
            Json::String(s) => !s.is_empty(),
            Json::Array(_) | Json::Object(_) => true,
        }),
    }
}

// @topic decision-gate-extraction
/// `===`; `None` when it depends on something not known.
pub fn equal(a: &DecisionValue, b: &DecisionValue) -> Option<bool> {
    use DecisionValue::{Object, Scalar, Undefined, Unknown};
    match (a, b) {
        (Unknown { .. }, _) | (_, Unknown { .. }) => None,
        // Two objects may or may not be the same one.
        (Object { .. }, Object { .. }) => None,
        (Undefined, Undefined) => Some(true),
        // Numbers compare as doubles, so `1` equals `1.0`.
        (Scalar(Json::Number(x)), Scalar(Json::Number(y))) => Some(x.as_f64() == y.as_f64()),
        (Scalar(x), Scalar(y)) => Some(x == y),
        _ => Some(false),
    }
}

fn boolean(value: bool) -> DecisionValue {
    DecisionValue::Scalar(Json::Bool(value))
}

fn is_nullish(value: &DecisionValue) -> bool {
    matches!(
        value,
        DecisionValue::Undefined | DecisionValue::Scalar(Json::Null)
    )
}

// @topic decision-gate-extraction
/// `inputs[i]` is the value bound to parameter `i`; `None` is a position nothing was bound to.
pub fn evaluate(e: &DecisionExpression, inputs: &[Option<DecisionValue>]) -> DecisionValue {
    evaluate_at(e, inputs, 0)
}

fn unsupported(e: &DecisionExpression) -> DecisionValue {
    unknown(e.reason.as_deref().unwrap_or("Unsupported expression."))
}

fn evaluate_at(
    e: &DecisionExpression,
    inputs: &[Option<DecisionValue>],
    depth: u32,
) -> DecisionValue {
    if depth > MAX_DEPTH {
        return unknown("Evaluation depth limit.");
    }
    let sub = |x: &DecisionExpression| evaluate_at(x, inputs, depth + 1);
    let operands = e.operands.as_deref().unwrap_or_default();
    match e.kind.as_str() {
        "literal" => DecisionValue::Scalar(e.value.clone().unwrap_or(Json::Null)),
        "undefined" => DecisionValue::Undefined,
        "input" => read_input(e, inputs),
        "object" => DecisionValue::Object {
            fields: e.fields.as_ref().map_or_else(IndexMap::new, |fields| {
                object_entries(fields)
                    .into_iter()
                    .map(|(key, x)| (key.clone(), sub(x)))
                    .collect()
            }),
            unknown_fields: e.fields.is_none().then(|| {
                let reason = e.reason.as_deref().unwrap_or("Object fields not modeled.");
                Box::new(unknown(reason))
            }),
        },
        "array" => DecisionValue::Object {
            fields: IndexMap::new(),
            unknown_fields: Some(Box::new(unknown("Array fields not modeled."))),
        },
        "conditional" => {
            let [c, a, b] = operands else {
                return unsupported(e);
            };
            if let Some(t) = truth(&sub(c)) {
                return sub(if t { a } else { b });
            }
            let x = sub(a);
            if equal(&x, &sub(b)) == Some(true) {
                x
            } else {
                unknown("Conditional argument depends on a runtime input.")
            }
        }
        "unary" => {
            let [operand] = operands else {
                return unsupported(e);
            };
            unary(e.op.as_deref(), sub(operand))
        }
        "binary" => {
            let [l, r] = operands else {
                return unsupported(e);
            };
            let op = e.op.as_deref().unwrap_or_default();
            let a = sub(l);
            let t = truth(&a);
            match op {
                "&&" => match t {
                    Some(false) => a,
                    Some(true) => sub(r),
                    // A falsy right side would settle the condition but not the value.
                    None => unknown("Left side of && depends on a runtime value."),
                },
                "||" => match t {
                    Some(true) => a,
                    Some(false) => sub(r),
                    None => unknown("Left side of || depends on a runtime value."),
                },
                "??" => {
                    if is_nullish(&a) {
                        sub(r)
                    } else {
                        a
                    }
                }
                _ => compare(op, &a, &sub(r)),
            }
        }
        _ => unsupported(e),
    }
}

fn read_input(e: &DecisionExpression, inputs: &[Option<DecisionValue>]) -> DecisionValue {
    let mut value = e
        .parameter
        .and_then(|i| inputs.get(i as usize).cloned().flatten())
        .unwrap_or_else(|| unknown("Caller input not known."));
    for p in e.path.as_deref().unwrap_or_default() {
        if is_nullish(&value) {
            return if e.optional_access == Some(true) {
                DecisionValue::Undefined
            } else {
                unknown("Property access may throw; base value is null/undefined.")
            };
        }
        value = match value {
            DecisionValue::Object {
                mut fields,
                unknown_fields,
            } => match (fields.swap_remove(p), unknown_fields) {
                (Some(field), _) => field,
                // An unknown member is not the same as a known omitted one.
                (None, Some(rest)) => *rest,
                (None, None) if INHERITED.contains(&p.as_str()) => {
                    unknown("Inherited properties are not modeled.")
                }
                (None, None) => DecisionValue::Undefined,
            },
            DecisionValue::Unknown { reason } => return unknown(reason),
            _ => return unknown("Property of a non-object is not modeled."),
        };
    }
    value
}

fn unary(op: Option<&str>, v: DecisionValue) -> DecisionValue {
    match op {
        Some("!") => truth(&v).map_or(v, |t| boolean(!t)),
        Some("nullish") => {
            if matches!(v, DecisionValue::Unknown { .. }) {
                v
            } else {
                boolean(is_nullish(&v))
            }
        }
        _ => match v {
            DecisionValue::Scalar(Json::Number(n)) if op == Some("-") => {
                let mut negated = n.as_f64().map_or(Json::Null, |n| Json::from(-n));
                as_javascript(&mut negated);
                DecisionValue::Scalar(negated)
            }
            DecisionValue::Scalar(Json::Number(n)) => DecisionValue::Scalar(Json::Number(n)),
            _ => unknown("Unary coercion not modeled."),
        },
    }
}

/// Equality, or an ordering of two numbers; any other operator reads as `>=`, as it does there.
fn compare(op: &str, a: &DecisionValue, b: &DecisionValue) -> DecisionValue {
    if op == "===" || op == "!==" {
        return match equal(a, b) {
            Some(q) => boolean(if op == "===" { q } else { !q }),
            None => unknown("Equality operands not fully known."),
        };
    }
    let number = |v: &DecisionValue| match v {
        DecisionValue::Scalar(Json::Number(n)) => n.as_f64(),
        _ => None,
    };
    match (number(a), number(b)) {
        (Some(x), Some(y)) => boolean(match op {
            "<" => x < y,
            "<=" => x <= y,
            ">" => x > y,
            _ => x >= y,
        }),
        _ => unknown("Relational coercion not modeled."),
    }
}

// @topic decision-gate-extraction
/// Positional binding with JavaScript default semantics; rest and spread stay unknown. The result
/// is indexed by parameter position.
pub fn bind_call(function: &FlowFunction, call: &CallBinding) -> Vec<Option<DecisionValue>> {
    let mut result: Vec<Option<DecisionValue>> = Vec::new();
    for p in function.inputs.iter().filter(|i| i.path.is_empty()) {
        let position = p.position as usize;
        let spread = call.spread_from.is_some_and(|from| p.position >= from);
        let value = if p.rest || spread {
            unknown("Spread/rest argument positions are unresolved.")
        } else {
            let mut value = call
                .args
                .get(position)
                .map_or(DecisionValue::Undefined, |arg| evaluate(arg, &[]));
            if value == DecisionValue::Undefined
                && let Some(default) = &p.default_value
            {
                value = evaluate(default, &result);
            }
            value
        };
        if result.len() <= position {
            result.resize(position + 1, None);
        }
        result[position] = Some(value);
    }
    result
}

#[cfg(test)]
mod tests {
    //! `decision_evaluate_cases.json` holds hand-written expressions and what `evaluate` and
    //! `bindCall` of `dist/decision/evaluate.js` answered for each.
    use super::*;
    use serde_json::{Map, json};

    fn read(value: &Json) -> DecisionValue {
        match value["kind"].as_str().unwrap() {
            "unknown" => unknown(value["reason"].as_str().unwrap()),
            "undefined" => DecisionValue::Undefined,
            "scalar" => DecisionValue::Scalar(value["value"].clone()),
            _ => DecisionValue::Object {
                fields: value["fields"]
                    .as_object()
                    .unwrap()
                    .iter()
                    .map(|(k, v)| (k.clone(), read(v)))
                    .collect(),
                unknown_fields: value.get("unknownFields").map(|v| Box::new(read(v))),
            },
        }
    }

    fn written(value: &DecisionValue) -> Json {
        match value {
            DecisionValue::Unknown { reason } => json!({ "kind": "unknown", "reason": reason }),
            DecisionValue::Undefined => json!({ "kind": "undefined" }),
            DecisionValue::Scalar(v) => json!({ "kind": "scalar", "value": v }),
            DecisionValue::Object {
                fields,
                unknown_fields,
            } => {
                let fields: Map<String, Json> = fields
                    .iter()
                    .map(|(k, v)| (k.clone(), written(v)))
                    .collect();
                let mut out = json!({ "kind": "object", "fields": fields });
                if let Some(rest) = unknown_fields {
                    out["unknownFields"] = written(rest);
                }
                out
            }
        }
    }

    fn from<T: serde::de::DeserializeOwned>(value: &Json) -> T {
        serde_json::from_value(value.clone()).unwrap()
    }

    #[test]
    fn expressions_and_call_bindings_match_typescript() {
        let cases: Json =
            serde_json::from_str(include_str!("decision_evaluate_cases.json")).unwrap();
        let inputs: Vec<_> = cases["inputs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| Some(read(v)))
            .collect();
        for case in cases["evaluate"].as_array().unwrap() {
            let found = evaluate(&from(&case[0]), &inputs);
            assert_eq!(written(&found), case[1], "{}", case[0]);
        }
        let function: FlowFunction = from(&cases["function"]);
        for case in cases["bind"].as_array().unwrap() {
            let found: Vec<Json> = bind_call(&function, &from(&case[0]))
                .iter()
                .map(|v| v.as_ref().map_or(Json::Null, written))
                .collect();
            assert_eq!(json!(found), case[1], "{}", case[0]);
        }
    }
}
