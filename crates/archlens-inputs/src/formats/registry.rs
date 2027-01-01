//! Descriptors and validation policy for registered inputs.

use serde::Serialize;
use serde_json::Value;

pub use crate::formats::CONNECTORS;
use crate::formats::Format;
use crate::formats::model::{InputsManifest, RuntimeManifest};
use crate::formats::validate::{validate_inputs_manifest, validate_runtime_manifest};

// @topic external-input-connectors
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct Connector {
    pub id: &'static str,
    pub version: u32,
    pub kinds: &'static [&'static str],
}

// @topic external-input-connectors
pub fn get_connector(id: &str) -> Result<&'static Connector, String> {
    CONNECTORS.iter().find(|c| c.id == id).ok_or_else(|| {
        let ids: Vec<&str> = CONNECTORS.iter().map(|c| c.id).collect();
        format!("Unknown connector {id}; registered: {}", ids.join(", "))
    })
}

// @topic external-input-connectors
pub fn find_connector_for_kind(kind: &str) -> Option<&'static Connector> {
    Format::for_kind(kind).map(Format::descriptor)
}

// @topic external-input-connectors
pub fn describe_connectors() -> Vec<Connector> {
    CONNECTORS.to_vec()
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq)]
pub enum NormalizedManifest {
    Runtime(RuntimeManifest),
    Inputs(InputsManifest),
}

// @topic external-input-connectors
pub fn parse_nested_manifest(raw: &[u8]) -> Result<RuntimeManifest, String> {
    let value = archlens_core::js::json_parse(&String::from_utf8_lossy(raw))?;
    validate_runtime_manifest(&value)
}

// @topic external-input-connectors
/// Recognizes either `runtime.json` or `archlens-inputs.json`.
pub fn parse_manifest(raw: &Value) -> Result<NormalizedManifest, String> {
    if raw.get("cpuProfilePath").is_some() {
        validate_runtime_manifest(raw).map(NormalizedManifest::Runtime)
    } else {
        validate_inputs_manifest(raw).map(NormalizedManifest::Inputs)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::formats::{MAPPING, is_reserved_kind};

    fn check_input_kinds(connectors: &[Connector]) -> Result<(), String> {
        let mut kinds = std::collections::HashSet::new();
        for connector in connectors {
            let id = connector.id;
            if connector.kinds.is_empty() {
                return Err(format!(
                    "{id} must declare at least one input kind in KINDS"
                ));
            }
            for &kind in connector.kinds {
                if kind.trim().is_empty() {
                    return Err(format!("{id} must replace the blank input kind in KINDS"));
                }
                if is_reserved_kind(kind) {
                    return Err(format!(
                        "{id} must replace reserved companion kind {kind} in KINDS"
                    ));
                }
                if !kinds.insert(kind) {
                    return Err(format!("duplicate input kind {kind} in {id}"));
                }
            }
        }
        Ok(())
    }

    #[test]
    fn input_kind_aliases_have_one_owner() {
        check_input_kinds(&CONNECTORS).unwrap();
    }

    #[test]
    fn rejects_unreachable_input_kinds() {
        let check = |kinds| {
            check_input_kinds(&[Connector {
                id: "sample",
                version: 1,
                kinds,
            }])
        };
        assert!(check(&[]).unwrap_err().contains("at least one input kind"));
        assert!(check(&[""]).unwrap_err().contains("blank input kind"));
        for kinds in [&[MAPPING], &["bundle"]] {
            assert!(
                check(kinds)
                    .unwrap_err()
                    .contains("reserved companion kind")
            );
        }
    }
}
