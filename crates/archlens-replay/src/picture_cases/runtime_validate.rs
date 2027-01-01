#[cfg(feature = "runtime-validate")]
use super::outcome::{Fail, Outcome};
#[cfg(feature = "runtime-validate")]
use serde_json::Value;

#[cfg(feature = "runtime-validate")]
pub(super) fn runtime_validate(name: &str, a: &[Value]) -> Option<Outcome> {
    use archlens_runtime::runtime::validate::*;
    let value = a.first().unwrap_or(&Value::Null);
    Some(match name {
        "validateRuntimeFacts" => validate_runtime_facts(value)
            .map_err(Fail::from)
            .and_then(super::read::out),
        "validateRuntimeDeltaFacts" => validate_runtime_delta_facts(value)
            .map_err(Fail::from)
            .and_then(super::read::out),
        _ => return None,
    })
}
