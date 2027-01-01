//! Exported declaration index and external JSX component usage from captured code.

mod jsx;
mod provider_limits;
mod rust_gaps;
mod text;
mod users;

use std::collections::HashSet;

use archlens_types::EngineEntity;
use archlens_types::graph::ProviderOutput;
use archlens_types::graph::attach::{Family, JoinKey};
use archlens_types::languages::{Collector, language_by_id};
use serde_json::{Map, Value, json};

use super::{Capture, Needs, Source, gap};

pub(super) const REL_CONTAINS: &str = "contains";
pub(super) const REL_IMPORTS: &str = "imports";
pub(super) const REL_REEXPORTS: &str = "re-exports";
pub(super) const REL_CALLS: &str = "calls";
pub(super) const REL_JSX: &str = "jsx";
pub(super) const REL_HERITAGE: &str = "heritage";

pub(super) const EXPORT_INDEX: Family = Family {
    kind: "export-index",
    provider: "export-discovery",
    key: JoinKey::EntityId,
    link_roles: &[],
};

pub(super) const EXTERNAL_JSX: Family = Family {
    kind: "external-jsx",
    provider: "export-discovery",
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
    families: &[EXPORT_INDEX, EXTERNAL_JSX],
    collect,
};

pub(super) fn attr_str<'a>(attrs: &'a Option<Value>, key: &str) -> Option<&'a str> {
    attrs.as_ref()?.get(key)?.as_str()
}

pub(super) fn collector_of(provider: &str) -> Option<Collector> {
    language_by_id(provider).map(|entry| entry.collector)
}

pub(super) fn is_ts_provider(provider: &str) -> bool {
    collector_of(provider) == Some(Collector::TypeScript)
}

pub(super) fn is_rust_provider(provider: &str) -> bool {
    collector_of(provider) == Some(Collector::Rust)
}

fn is_index_provider(provider: &str) -> bool {
    matches!(
        collector_of(provider),
        Some(Collector::TypeScript | Collector::Rust)
    )
}

fn collect(capture: &Capture<'_>) -> Result<Option<ProviderOutput>, String> {
    if capture.code.is_empty() {
        return Ok(None);
    }
    let mut output = ProviderOutput {
        provider: EXPORT_INDEX.provider.into(),
        ..ProviderOutput::default()
    };
    let mut seen = HashSet::new();

    let has_decls = capture
        .code
        .iter()
        .any(|p| is_index_provider(&p.provider) && p.collected.contains("declaration"));
    if has_decls {
        output.collected.insert(EXPORT_INDEX.kind.into());
        collect_export_index(capture, &mut output, &mut seen);
    } else if capture.code.iter().any(|p| is_index_provider(&p.provider)) {
        gap(
            &mut output,
            &[EXPORT_INDEX],
            None,
            None,
            "No TS or Rust declarations were collected for export-index.".into(),
        );
    }

    let has_jsx = capture
        .code
        .iter()
        .any(|p| is_ts_provider(&p.provider) && p.collected.contains("site:jsx"));
    if has_jsx {
        output.collected.insert(EXTERNAL_JSX.kind.into());
        jsx::collect_external_jsx(capture, &mut output, &mut seen);
    } else if capture.code.iter().any(|p| is_ts_provider(&p.provider)) {
        gap(
            &mut output,
            &[EXTERNAL_JSX],
            None,
            None,
            "TypeScript JSX sites were not collected for external-jsx.".into(),
        );
    }

    if output.collected.is_empty() && output.limits.is_empty() {
        return Ok(None);
    }
    Ok(Some(output))
}

fn collect_export_index(
    capture: &Capture<'_>,
    output: &mut ProviderOutput,
    seen: &mut HashSet<String>,
) {
    let exported: Vec<&EngineEntity> = capture
        .code
        .iter()
        .filter(|p| is_index_provider(&p.provider) && p.collected.contains("declaration"))
        .flat_map(|p| &p.entities)
        .filter(|e| e.kind == "declaration" && e.exported == Some(true))
        .collect();
    let usage = users::UsageIndex::build(capture.code, &exported, output);

    for decl in exported {
        let Some(name) = decl.name.as_deref().filter(|n| !n.trim().is_empty()) else {
            gap(
                output,
                &[EXPORT_INDEX],
                Some(&decl.location.file),
                Some(&decl.id),
                format!("Exported declaration {} has no name.", decl.id),
            );
            continue;
        };
        let row_id = format!("{}:{}", EXPORT_INDEX.provider, decl.id);
        if !seen.insert(row_id.clone()) {
            continue;
        }
        let source = capture
            .head
            .files
            .get(&decl.location.file)
            .map(String::as_str);
        let mut attrs = Map::new();
        attrs.insert("joinKey".into(), json!(decl.id));
        if let Some(sig) = text::extract_signature(&decl.provider, decl, source) {
            attrs.insert("signature".into(), json!(sig));
        }
        if let Some(src) = source
            && let Some(doc) = text::extract_doc(&decl.provider, src, decl.location.line)
        {
            attrs.insert("doc".into(), json!(doc));
        }
        if let Some(count) = usage.count(decl) {
            attrs.insert("usingFiles".into(), json!(count));
        }
        output.entities.push(EngineEntity {
            id: row_id,
            provider: EXPORT_INDEX.provider.into(),
            kind: "extension".into(),
            subkind: Some(EXPORT_INDEX.kind.into()),
            name: Some(name.to_string()),
            qualified_name: decl.qualified_name.clone(),
            exported: None,
            location: decl.location.clone(),
            certainty: decl.certainty.clone(),
            text: None,
            attrs: Some(Value::Object(attrs)),
        });
    }
}

#[cfg(test)]
mod tests;
