use archlens_core::js;

use archlens_report_model::doc::{Raw, RawMap};

pub(super) const DEFAULT_VERSION: &str = "v0";
pub(super) const SEEDED_VERSIONS: [&str; 3] = [DEFAULT_VERSION, "in", "prior-frame"];

pub(super) const FRAME_KEYS: [&str; 6] =
    ["title", "caption", "side", "source", "resources", "steps"];
pub(super) const RESOURCE_KEYS: [&str; 8] = [
    "id", "title", "format", "size", "seeded", "caption", "anchor", "anchors",
];
pub(super) const STEP_KEYS: [&str; 11] = [
    "id",
    "title",
    "kind",
    "guard",
    "pass",
    "coalesces",
    "caption",
    "anchor",
    "anchors",
    "reads",
    "writes",
];
pub(super) const ACCESS_KEYS: [&str; 9] = [
    "resource", "mode", "loadOp", "storeOp", "slot", "version", "caption", "anchor", "anchors",
];
pub(super) const COALESCES_KEYS: [&str; 3] = ["anchor", "anchors", "caption"];

pub(super) fn value_or(map: &RawMap, key: &str, fallback: &str) -> Raw {
    match map.get(key) {
        None | Some(Raw::Null) => Raw::Str(fallback.into()),
        Some(value) => value.clone(),
    }
}

/// `map.key`, when it is truthy.
pub(super) fn truthy(map: &RawMap, key: &str) -> Option<Raw> {
    map.get(key).filter(|value| value.truthy()).cloned()
}

pub(super) fn nonblank<'a>(map: &'a RawMap, key: &str) -> Option<&'a str> {
    map.get(key)
        .and_then(Raw::as_str)
        .filter(|text| !js::js_trim(text).is_empty())
}

/// `access.version ?? 'v0'`.
pub(super) fn version_of(access: &RawMap) -> Raw {
    value_or(access, "version", DEFAULT_VERSION)
}

/// `step.pass ?? step.id`; only a string can name a measured pass.
pub(super) fn pass_key(step: &RawMap) -> Option<&str> {
    match step.get("pass") {
        None | Some(Raw::Null) => step.get("id").and_then(Raw::as_str),
        Some(value) => value.as_str(),
    }
}
