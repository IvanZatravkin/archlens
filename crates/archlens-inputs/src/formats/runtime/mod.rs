//! Mirrors `src/connectors/runtime.ts`: parses a CPU profile, V8 coverage and source maps, and
//! checks embedded sources against the capture.
//! @feature runtime-profile-attribution

use serde_json::Value;

use crate::formats::checks::make_failed_connector_result;
use crate::formats::model::ConnectorResult;
use archlens_core::connectors::runtime::RuntimeInputFacts;

pub(super) mod groups;
pub(super) mod manifest;

mod bundles;
mod contents;
mod mappings;
#[cfg(test)]
mod tests;

pub use bundles::parse_runtime_inputs;
pub use mappings::{compute_line_starts, offset_to_line_col, parse_source_map_text};

use crate::formats::Entries;
use crate::input::{Input, apply_companion_revision_checks};
use archlens_core::connectors::model::RevisionCheck;

pub mod api {
    pub use super::{
        RUNTIME_KINDS, RuntimeBundleRawInput, RuntimeRawInput, compute_line_starts,
        offset_to_line_col, parse_runtime_inputs, parse_source_map_text,
    };
}

pub(super) type Facts = RuntimeInputFacts;
pub(super) const KINDS: &[&str] = &RUNTIME_KINDS;
pub(super) const ENTRIES: Entries = Entries::Composite;

pub(super) fn parse(
    input: Input<'_, manifest::Prepared>,
) -> Result<ConnectorResult<Facts>, String> {
    let manifest::Prepared {
        raw,
        revision,
        companions,
    } = input.data;
    let mut result = match raw {
        Ok((manifest, raw)) => {
            bundles::parse_runtime_inputs_with_manifest(manifest, raw, input.context)?
        }
        Err(params) => make_failed_connector_result(*params),
    };
    result.checks.revision = revision;
    result.status_lines = crate::formats::checks::build_connector_status_lines(&result.checks);
    apply_companion_revision_checks(&mut result, &companions, false);
    Ok(result)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Part {
    Nested,
    Profile,
    Coverage,
    Bundle,
    Map,
}

// Bundles accompany a flat CPU profile but are not standalone connector kinds.
macro_rules! runtime_kinds {
    ($($name:literal => $part:ident,)+) => {
        pub const RUNTIME_KINDS: [&str; [$($name,)+].len()] = [$($name,)+];
        impl Part {
            pub(super) fn of(kind: &str) -> Option<Self> {
                match kind {
                    $($name => Some(Self::$part),)+
                    "bundle" => Some(Self::Bundle),
                    _ => None,
                }
            }
        }
    };
}

runtime_kinds! {
    "runtime" => Nested,
    "runtime-manifest" => Nested,
    "cpuprofile" => Profile,
    "v8-coverage" => Coverage,
    "source-map" => Map,
}

// @topic source-map-runtime
#[derive(Clone, Debug, Default)]
pub struct RuntimeBundleRawInput {
    pub bundle_path: String,
    pub source_map_path: Option<String>,
    pub bundle_raw: Option<Vec<u8>>,
    pub source_map_raw: Option<Vec<u8>>,
    pub bundle_missing_reason: Option<String>,
    pub source_map_missing_reason: Option<String>,
    pub bundle_bytes: Option<u64>,
    pub source_map_bytes: Option<u64>,
}

// @topic source-map-runtime
#[derive(Clone, Debug, Default)]
pub struct RuntimeRawInput {
    pub manifest: Value,
    pub manifest_path: Option<String>,
    pub cpu_profile_raw: Vec<u8>,
    pub cpu_profile_bytes: Option<u64>,
    pub coverage_raw: Option<Vec<u8>>,
    pub coverage_bytes: Option<u64>,
    pub coverage_missing_reason: Option<String>,
    pub coverage_revision: Option<RevisionCheck>,
    pub bundles: Vec<RuntimeBundleRawInput>,
}
