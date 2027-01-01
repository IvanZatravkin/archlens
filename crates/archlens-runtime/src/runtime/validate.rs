//! Mirrors `src/runtime/validate.ts`.

use serde::de::DeserializeOwned;
use serde_json::{Map, Value};

use archlens_core::runtime::model::{RuntimeDeltaFacts, RuntimeFacts};
use archlens_core::validate::{
    as_object, assert_allowed_keys, assert_boolean, assert_finite_number, assert_non_empty_string,
    assert_non_negative_int, assert_one_of, assert_optional_string, assert_string_array,
    assert_unit_share,
};

type Check = Result<(), String>;
type Object = Map<String, Value>;

fn each(value: Option<&Value>, at: &str, check: impl Fn(Option<&Value>, &str) -> Check) -> Check {
    let items = value
        .and_then(Value::as_array)
        .ok_or_else(|| format!("{at} must be an array"))?;
    for (i, item) in items.iter().enumerate() {
        check(Some(item), &format!("{at}[{i}]"))?;
    }
    Ok(())
}

fn object<'a>(value: Option<&'a Value>, keys: &[&str], at: &str) -> Result<&'a Object, String> {
    let obj = as_object(value, at)?;
    assert_allowed_keys(obj, keys, at)?;
    Ok(obj)
}

fn non_empty(obj: &Object, at: &str, key: &str) -> Check {
    assert_non_empty_string(obj.get(key), &format!("{at}.{key}")).map(drop)
}

fn optional_string(obj: &Object, at: &str, key: &str) -> Check {
    assert_optional_string(obj.get(key), &format!("{at}.{key}")).map(drop)
}

fn string_array(obj: &Object, at: &str, key: &str) -> Check {
    assert_string_array(obj.get(key), &format!("{at}.{key}")).map(drop)
}

fn boolean(obj: &Object, at: &str, key: &str) -> Result<bool, String> {
    assert_boolean(obj.get(key), &format!("{at}.{key}"))
}

fn non_negative(obj: &Object, at: &str, key: &str) -> Check {
    let at = format!("{at}.{key}");
    assert_finite_number(obj.get(key), &at, 0.0, f64::INFINITY).map(drop)
}

fn share(obj: &Object, at: &str, key: &str) -> Check {
    assert_unit_share(obj.get(key), &format!("{at}.{key}")).map(drop)
}

fn count(obj: &Object, at: &str, key: &str) -> Result<f64, String> {
    assert_non_negative_int(obj.get(key), &format!("{at}.{key}"))
}

/// `null` passes; an absent value does not.
fn nullable(obj: &Object, at: &str, key: &str, check: fn(&Object, &str, &str) -> Check) -> Check {
    if obj.get(key) == Some(&Value::Null) {
        return Ok(());
    }
    check(obj, at, key)
}

fn nullable_count(obj: &Object, at: &str, key: &str) -> Check {
    nullable(obj, at, key, |o, a, k| count(o, a, k).map(drop))
}

fn share_delta(obj: &Object, at: &str, key: &str) -> Check {
    assert_finite_number(obj.get(key), &format!("{at}.{key}"), -1.0, 1.0).map(drop)
}

fn calls(obj: &Object, at: &str, coverage_missing: bool) -> Check {
    if coverage_missing && obj.get("calls") != Some(&Value::Null) {
        return Err(format!(
            "{at}.calls must be null when coverageMissing is true"
        ));
    }
    nullable_count(obj, at, "calls")
}

fn breakdown(value: Option<&Value>, at: &str) -> Check {
    let times = ["totalMs", "capturedMs", "externalMs", "unmappedMs"];
    let shares = ["capturedShare", "externalShare", "unmappedShare"];
    let obj = object(value, &[&times[..], &shares[..]].concat(), at)?;
    for key in times {
        non_negative(obj, at, key)?;
    }
    for key in shares {
        share(obj, at, key)?;
    }
    Ok(())
}

fn landing(value: Option<&Value>, at: &str) -> Check {
    let obj = object(value, &["folder", "unionMs", "share"], at)?;
    non_empty(obj, at, "folder")?;
    non_negative(obj, at, "unionMs")?;
    share(obj, at, "share")
}

fn route(value: Option<&Value>, coverage_missing: bool, at: &str) -> Check {
    let keys = [
        "callerFolder",
        "calleeFolder",
        "unionMs",
        "share",
        "calls",
        "noImport",
        "filePairs",
        "landings",
    ];
    let obj = object(value, &keys, at)?;
    non_empty(obj, at, "callerFolder")?;
    non_empty(obj, at, "calleeFolder")?;
    non_negative(obj, at, "unionMs")?;
    share(obj, at, "share")?;
    calls(obj, at, coverage_missing)?;
    boolean(obj, at, "noImport")?;
    if obj.contains_key("filePairs") {
        count(obj, at, "filePairs")?;
    }
    if let Some(landings) = obj.get("landings") {
        each(Some(landings), &format!("{at}.landings"), landing)?;
    }
    Ok(())
}

fn folder(value: Option<&Value>, coverage_missing: bool, at: &str) -> Check {
    let keys = [
        "folder",
        "selfMs",
        "selfShare",
        "stackMs",
        "stackShare",
        "calls",
    ];
    let obj = object(value, &keys, at)?;
    non_empty(obj, at, "folder")?;
    non_negative(obj, at, "selfMs")?;
    share(obj, at, "selfShare")?;
    if obj.contains_key("stackMs") {
        non_negative(obj, at, "stackMs")?;
    }
    if obj.contains_key("stackShare") {
        share(obj, at, "stackShare")?;
    }
    if obj.contains_key("calls") {
        calls(obj, at, coverage_missing)?;
    }
    Ok(())
}

fn file_pair(value: Option<&Value>, coverage_missing: bool, at: &str) -> Check {
    let names = ["callerFile", "calleeFile", "callerFolder", "calleeFolder"];
    let rest = ["unionMs", "share", "calls", "noImport", "line"];
    let obj = object(value, &[&names[..], &rest[..]].concat(), at)?;
    for key in names {
        non_empty(obj, at, key)?;
    }
    non_negative(obj, at, "unionMs")?;
    share(obj, at, "share")?;
    calls(obj, at, coverage_missing)?;
    boolean(obj, at, "noImport")?;
    if obj.contains_key("line") && count(obj, at, "line")? < 1.0 {
        return Err(format!("{at}.line must be >= 1"));
    }
    Ok(())
}

fn schema_and_view(obj: &Object, at: &str, view: &str) -> Check {
    if obj.get("schemaVersion").and_then(Value::as_f64) != Some(1.0) {
        return Err(format!("{at}.schemaVersion must be 1"));
    }
    if obj.get("view").and_then(Value::as_str) != Some(view) {
        return Err(format!("{at}.view must be '{view}'"));
    }
    Ok(())
}

fn folder_depth(obj: &Object, at: &str) -> Check {
    if count(obj, at, "folderDepth")? < 1.0 {
        return Err(format!("{at}.folderDepth must be >= 1"));
    }
    Ok(())
}

fn typed<T: DeserializeOwned>(value: &Value, at: &str) -> Result<T, String> {
    T::deserialize(value).map_err(|e| format!("{at}: {e}"))
}

// @topic schema-validation
pub fn validate_runtime_facts(value: &Value) -> Result<RuntimeFacts, String> {
    let at = "runtimeFacts";
    let keys = [
        "schemaVersion",
        "view",
        "headRevision",
        "profileRevision",
        "command",
        "chromeVersion",
        "folderDepth",
        "coverageMissing",
        "unmappedScripts",
        "ambiguousSources",
        "breakdown",
        "routes",
        "folders",
        "subfolders",
        "filePairs",
        "statusLines",
    ];
    let obj = object(Some(value), &keys, at)?;
    schema_and_view(obj, at, "runtime-routes")?;
    for key in [
        "headRevision",
        "profileRevision",
        "command",
        "chromeVersion",
    ] {
        optional_string(obj, at, key)?;
    }
    folder_depth(obj, at)?;
    let missing = boolean(obj, at, "coverageMissing")?;
    count(obj, at, "unmappedScripts")?;
    count(obj, at, "ambiguousSources")?;
    breakdown(obj.get("breakdown"), "runtimeFacts.breakdown")?;
    each(obj.get("routes"), "runtimeFacts.routes", |v, at| {
        route(v, missing, at)
    })?;
    each(obj.get("folders"), "runtimeFacts.folders", |v, at| {
        folder(v, missing, at)
    })?;
    if let Some(subfolders) = obj.get("subfolders") {
        each(Some(subfolders), "runtimeFacts.subfolders", |v, at| {
            folder(v, missing, at)
        })?;
    }
    if let Some(pairs) = obj.get("filePairs") {
        each(Some(pairs), "runtimeFacts.filePairs", |v, at| {
            file_pair(v, missing, at)
        })?;
    }
    string_array(obj, at, "statusLines")?;
    typed(value, at)
}

const DELTA_PRESENCE: [&str; 4] = ["both", "new", "gone", "snapshot"];
const DELTA_VERDICT: [&str; 4] = ["hotter", "cooler", "within-noise", "snapshot"];
const ANCESTRY_STATUS: [&str; 3] = ["ancestor", "not-ancestor", "unchecked"];
const SCENARIO_STATUS: [&str; 3] = ["matched", "mismatch", "unchecked"];

fn one_of<'a>(obj: &'a Object, at: &str, key: &str, allowed: &[&str]) -> Result<&'a str, String> {
    assert_one_of(obj.get(key), allowed, &format!("{at}.{key}"))
}

fn delta_threshold(value: Option<&Value>, at: &str) -> Check {
    let shares = ["absFloor", "relativeFactor", "minShareFloor"];
    let obj = object(value, &[&shares[..], &["source"]].concat(), at)?;
    for key in shares {
        share(obj, at, key)?;
    }
    non_empty(obj, at, "source")
}

fn profile_summary(value: Option<&Value>, at: &str) -> Check {
    let shares = ["capturedShare", "externalShare", "unmappedShare"];
    let rest = [
        "revision",
        "command",
        "coverageMissing",
        "totalMs",
        "statusLines",
    ];
    let obj = object(value, &[&shares[..], &rest[..]].concat(), at)?;
    optional_string(obj, at, "revision")?;
    optional_string(obj, at, "command")?;
    boolean(obj, at, "coverageMissing")?;
    for key in shares {
        share(obj, at, key)?;
    }
    non_negative(obj, at, "totalMs")?;
    string_array(obj, at, "statusLines")
}

fn delta_route(value: Option<&Value>, at: &str) -> Check {
    let keys = [
        "callerFolder",
        "calleeFolder",
        "presence",
        "verdict",
        "baseShare",
        "headShare",
        "shareDelta",
        "baseUnionMs",
        "headUnionMs",
        "baseCalls",
        "headCalls",
        "noImport",
    ];
    let obj = object(value, &keys, at)?;
    non_empty(obj, at, "callerFolder")?;
    non_empty(obj, at, "calleeFolder")?;
    one_of(obj, at, "presence", &DELTA_PRESENCE)?;
    one_of(obj, at, "verdict", &DELTA_VERDICT)?;
    nullable(obj, at, "baseShare", share)?;
    share(obj, at, "headShare")?;
    nullable(obj, at, "shareDelta", share_delta)?;
    nullable(obj, at, "baseUnionMs", non_negative)?;
    non_negative(obj, at, "headUnionMs")?;
    nullable_count(obj, at, "baseCalls")?;
    nullable_count(obj, at, "headCalls")?;
    boolean(obj, at, "noImport").map(drop)
}

fn delta_folder(value: Option<&Value>, at: &str) -> Check {
    let keys = [
        "folder",
        "presence",
        "verdict",
        "baseSelfShare",
        "headSelfShare",
        "selfShareDelta",
        "baseSelfMs",
        "headSelfMs",
        "baseStackShare",
        "headStackShare",
        "stackShareDelta",
        "baseCalls",
        "headCalls",
    ];
    let obj = object(value, &keys, at)?;
    non_empty(obj, at, "folder")?;
    one_of(obj, at, "presence", &DELTA_PRESENCE)?;
    one_of(obj, at, "verdict", &DELTA_VERDICT)?;
    nullable(obj, at, "baseSelfShare", share)?;
    share(obj, at, "headSelfShare")?;
    nullable(obj, at, "selfShareDelta", share_delta)?;
    nullable(obj, at, "baseSelfMs", non_negative)?;
    non_negative(obj, at, "headSelfMs")?;
    if obj.contains_key("baseStackShare") {
        nullable(obj, at, "baseStackShare", share)?;
    }
    if obj.contains_key("headStackShare") {
        share(obj, at, "headStackShare")?;
    }
    if obj.contains_key("stackShareDelta") {
        nullable(obj, at, "stackShareDelta", share_delta)?;
    }
    nullable_count(obj, at, "baseCalls")?;
    nullable_count(obj, at, "headCalls")
}

// @topic schema-validation
pub fn validate_runtime_delta_facts(value: &Value) -> Result<RuntimeDeltaFacts, String> {
    let at = "runtimeDelta";
    let keys = [
        "schemaVersion",
        "view",
        "mode",
        "folderDepth",
        "headRevision",
        "baseRevision",
        "ancestry",
        "scenario",
        "headProfile",
        "baseProfile",
        "threshold",
        "claimNote",
        "warnings",
        "routes",
        "folders",
        "statusLines",
    ];
    let obj = object(Some(value), &keys, at)?;
    schema_and_view(obj, at, "runtime-delta")?;
    let mode = one_of(obj, at, "mode", &["comparison", "snapshot"])?;
    folder_depth(obj, at)?;
    optional_string(obj, at, "headRevision")?;
    optional_string(obj, at, "baseRevision")?;
    one_of(obj, at, "ancestry", &ANCESTRY_STATUS)?;
    one_of(obj, at, "scenario", &SCENARIO_STATUS)?;
    profile_summary(obj.get("headProfile"), "runtimeDelta.headProfile")?;
    match (mode, obj.get("baseProfile")) {
        ("comparison", None) => {
            return Err("runtimeDelta.baseProfile is required in comparison mode".to_string());
        }
        ("comparison", base) => profile_summary(base, "runtimeDelta.baseProfile")?,
        (_, Some(_)) => {
            return Err("runtimeDelta.baseProfile must be omitted in snapshot mode".to_string());
        }
        (_, None) => {}
    }
    delta_threshold(obj.get("threshold"), "runtimeDelta.threshold")?;
    non_empty(obj, at, "claimNote")?;
    string_array(obj, at, "warnings")?;
    each(obj.get("routes"), "runtimeDelta.routes", delta_route)?;
    each(obj.get("folders"), "runtimeDelta.folders", delta_folder)?;
    string_array(obj, at, "statusLines")?;
    typed(value, at)
}

#[cfg(test)]
mod validation_tests;
