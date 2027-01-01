//! Function-level coverage from caller-named llvm-cov or Istanbul/Jest JSON exports.

use std::collections::HashSet;

use archlens_core::util::slash;
use archlens_types::EngineEntity;
use archlens_types::graph::ProviderOutput;
use archlens_types::graph::attach::{Family, JoinKey};
use indexmap::IndexMap;
use serde_json::{Value, json};

use super::{Capture, Needs, Source, function_entity, gap};

mod jest;
mod llvm;
mod llvm_match;

// @topic external-input-connectors
/// Caller-named coverage export loaded on demand by the host.
#[derive(Clone, Debug, PartialEq)]
pub struct CoverageInput {
    pub path: String,
    pub root: String,
    pub revision: String,
    pub json: Option<Value>,
    pub error: Option<String>,
}

const LLVM: Family = Family {
    kind: "llvm-by-function",
    provider: "coverage",
    key: JoinKey::EntityId,
    link_roles: &[],
};
const JEST: Family = Family {
    kind: "jest-by-function",
    provider: "coverage",
    key: JoinKey::EntityId,
    link_roles: &[],
};

pub(super) const NEEDS: Needs = Needs {
    history: false,
    changes: false,
    measurements: false,
    code: true,
    on_request: true,
};
pub(super) const SOURCE: Source = Source {
    families: &[LLVM, JEST],
    collect,
};

enum Slot<'a> {
    Hit(&'a EngineEntity, u64),
    Ambiguous,
    Invalid,
}
enum Match<'a> {
    None,
    One(&'a EngineEntity),
    Ambiguous,
}
type EndKey<'a> = (&'a str, (u32, u32));
type EndEntry<'a> = (bool, Option<&'a EngineEntity>);

fn collect(capture: &Capture<'_>) -> Result<Option<ProviderOutput>, String> {
    let Some(extra) = capture.inputs.extra else {
        return Ok(None);
    };
    if extra.llvm_cov.is_none() && extra.jest.is_none() {
        return Ok(None);
    }
    let mut output = ProviderOutput {
        provider: LLVM.provider.into(),
        ..ProviderOutput::default()
    };
    if let Some(input) = extra.llvm_cov {
        llvm::collect_llvm(capture, input, &mut output);
    }
    if let Some(input) = extra.jest {
        jest::collect_jest(capture, input, &mut output);
    }
    Ok(Some(output))
}

fn cov_gap(
    out: &mut ProviderOutput,
    family: Family,
    path: Option<&str>,
    subject: Option<&str>,
    detail: String,
) {
    gap(out, &[family], path, subject, detail);
}

fn prepare_input<'a>(
    capture: &Capture<'_>,
    input: &'a CoverageInput,
    family: Family,
    out: &mut ProviderOutput,
) -> Option<(&'a Value, String)> {
    if let Some(err) = input.error.as_deref() {
        cov_gap(
            out,
            family,
            None,
            None,
            format!("Failed to load {} from {}: {err}", family.kind, input.path),
        );
        return None;
    }
    let Some(json) = input.json.as_ref() else {
        cov_gap(
            out,
            family,
            None,
            None,
            format!(
                "No coverage JSON loaded for {} ({}).",
                family.kind, input.path
            ),
        );
        return None;
    };
    match capture.head.revision.as_deref() {
        Some(rev) if !rev.is_empty() && rev == input.revision => {}
        Some(rev) => {
            cov_gap(
                out,
                family,
                None,
                None,
                format!(
                    "Coverage revision {} for {} does not match head revision {rev}.",
                    input.revision, family.kind
                ),
            );
            return None;
        }
        None => {
            cov_gap(
                out,
                family,
                None,
                None,
                format!(
                    "No captured head revision to verify {} ({}).",
                    family.kind, input.path
                ),
            );
            return None;
        }
    }
    let Some(root) = normalize_path(&input.root).filter(|r| is_absolute_norm(r)) else {
        cov_gap(
            out,
            family,
            None,
            None,
            format!(
                "Invalid coverage root {:?} for {}.",
                input.root, family.kind
            ),
        );
        return None;
    };
    Some((json, root))
}

fn is_absolute_norm(path: &str) -> bool {
    let b = path.as_bytes();
    path.starts_with('/')
        || (b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && b[2] == b'/')
}

fn normalize_path(raw: &str) -> Option<String> {
    if raw.trim().is_empty() || raw.contains('\0') {
        return None;
    }
    let s = slash(raw);
    let b = s.as_bytes();
    let (prefix, rest) = if let Some(tail) = s.strip_prefix('/') {
        ("/", tail)
    } else if b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && b[2] == b'/' {
        (&s[..2], &s[3..])
    } else {
        ("", s.as_str())
    };
    let mut parts = Vec::new();
    for seg in rest.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            other => parts.push(other),
        }
    }
    let joined = parts.join("/");
    if prefix == "/" {
        Some(format!("/{joined}"))
    } else if !prefix.is_empty() {
        Some(format!("{prefix}/{joined}"))
    } else {
        (!joined.is_empty()).then_some(joined)
    }
}

fn strip_root(raw_path: &str, norm_root: &str) -> Option<String> {
    let norm = normalize_path(raw_path)?;
    let rel = if norm_root == "/" || norm_root.ends_with('/') {
        norm.strip_prefix(norm_root)?
    } else {
        norm.strip_prefix(norm_root)?.strip_prefix('/')?
    };
    (!rel.is_empty()).then(|| rel.to_string())
}

fn resolve_path(
    capture: &Capture<'_>,
    root: &str,
    raw: &str,
    family: Family,
    out: &mut ProviderOutput,
    seen: &mut HashSet<String>,
) -> Option<String> {
    let Some(rel) = strip_root(raw, root) else {
        if seen.insert(raw.to_string()) {
            cov_gap(
                out,
                family,
                None,
                None,
                format!("Coverage path {raw} is outside root {root}."),
            );
        }
        return None;
    };
    if !capture.head.files.contains_key(&rel) {
        if seen.insert(rel.clone()) {
            cov_gap(
                out,
                family,
                Some(&rel),
                None,
                format!("Coverage path {rel} is not in captured sources."),
            );
        }
        return None;
    }
    Some(rel)
}

fn record_slot<'a>(
    measured: &mut IndexMap<&'a str, Slot<'a>>,
    entity: &'a EngineEntity,
    count: Option<u64>,
) {
    match (measured.get_mut(entity.id.as_str()), count) {
        (Some(slot), Some(_)) => *slot = Slot::Ambiguous,
        (Some(slot), None) => *slot = Slot::Invalid,
        (None, Some(hits)) => {
            measured.insert(entity.id.as_str(), Slot::Hit(entity, hits));
        }
        (None, None) => {
            measured.insert(entity.id.as_str(), Slot::Invalid);
        }
    }
}

fn emit_measurements(out: &mut ProviderOutput, family: Family, measured: IndexMap<&str, Slot<'_>>) {
    for (id, slot) in measured {
        match slot {
            Slot::Hit(entity, hits) => out.entities.push(EngineEntity {
                id: format!("{}:{}", family.kind, entity.id),
                provider: family.provider.into(),
                kind: "extension".into(),
                subkind: Some(family.kind.into()),
                name: entity.name.clone(),
                qualified_name: entity.qualified_name.clone(),
                exported: None,
                location: entity.location.clone(),
                certainty: "measured".into(),
                text: None,
                attrs: Some(json!({"joinKey": entity.id, "hits": hits})),
            }),
            Slot::Ambiguous => cov_gap(
                out,
                family,
                None,
                Some(id),
                format!("Ambiguous {} count for {id}.", family.kind),
            ),
            Slot::Invalid => {}
        }
    }
}

#[cfg(test)]
mod tests;
