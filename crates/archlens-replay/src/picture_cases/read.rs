use super::outcome::Fail;
use serde::de::DeserializeOwned;
use serde_json::Value;

/// Argument `index`, where a missing argument reads as `null`.
pub fn arg<T: DeserializeOwned>(args: &[Value], index: usize) -> Result<T, Fail> {
    let value = args.get(index).unwrap_or(&Value::Null);
    T::deserialize(value).map_err(|e| Fail::Harness(format!("argument {index}: {e}")))
}

/// Takes argument `index` apart while reading it, so that a review of gigabytes is not held twice.
#[cfg(any(
    feature = "workspace-folders",
    feature = "summaries-facts",
    feature = "pictures-facts",
))]
pub fn owned<T: DeserializeOwned>(args: &mut [Value], index: usize) -> Result<T, Fail> {
    let value = args.get_mut(index).map(Value::take).unwrap_or_default();
    let refused = |e: String| Fail::Harness(format!("argument {index}: {e}"));
    #[cfg(feature = "store")]
    if let Some(dir) = value.get("$review").and_then(Value::as_str) {
        use archlens_store::review_store::read_review_report;
        // The typed review and its text take far less memory than the review as a JSON value.
        let text = read_review_report(std::path::Path::new(dir))
            .map_err(|e| refused(e.to_string()))
            .and_then(|r| serde_json::to_vec(&r.data).map_err(|e| refused(e.to_string())))?;
        return serde_json::from_slice(&text).map_err(|e| refused(e.to_string()));
    }
    T::deserialize(value).map_err(|e| refused(e.to_string()))
}

#[cfg(any(
    feature = "runtime-facts",
    feature = "runtime-delta",
    feature = "runtime-join",
    feature = "connectors-runtime",
    feature = "connectors-checks",
    feature = "connectors-istanbul-coverage",
    feature = "connectors-git-history",
    feature = "connectors-authored-diagrams",
    feature = "pictures-verify",
    feature = "summaries-facts",
    feature = "summaries-encode",
))]
pub fn field<T: DeserializeOwned>(object: &Value, key: &str) -> Result<T, Fail> {
    T::deserialize(&object[key]).map_err(|e| Fail::Harness(format!("field {key}: {e}")))
}

pub(super) fn out(value: impl serde::Serialize) -> super::outcome::Outcome {
    serde_json::to_value(value)
        .map(super::outcome::Answer::from)
        .map_err(|e| Fail::Harness(e.to_string()))
}

/// The answer TypeScript's callback gave to these arguments.
#[cfg(feature = "connectors-validate")]
pub(super) fn replay(callback: &Value, args: Value) -> Value {
    let table = callback["$fn"].as_array().expect("a recorded callback");
    match table.iter().find(|row| row[0] == args) {
        Some(row) => row[1].clone(),
        None => panic!("asked a callback what TypeScript did not ask: {args}"),
    }
}
