mod declarations;
mod modules;
mod relations;

pub use declarations::{project_declarations, signature_unavailable_unknowns};
pub use modules::project_modules;
pub use relations::project_relations;

use std::collections::BTreeMap;
use std::time::Instant;

use archlens_types::ts_types::{DeclRef, TypeScriptEvidence};
use archlens_types::{Config, EngineSnapshot, Snapshot};

use crate::js::{js_cmp, locale_compare};
use crate::model::{Analysis, AnalysisMetrics, SourceNode, Unknown};

fn file_id(file: &str) -> String {
    format!("{file}#file")
}

fn package_name(specifier: &str) -> String {
    let parts: Vec<&str> = specifier.split('/').collect();
    if specifier.starts_with('@') {
        parts.iter().take(2).copied().collect::<Vec<_>>().join("/")
    } else {
        parts.first().copied().unwrap_or(specifier).to_string()
    }
}

fn unknown_sort_key(item: &Unknown) -> String {
    format!(
        "{}:{:09}:{}:{}",
        item.file, item.line, item.kind, item.detail
    )
}

/// `stable(unknowns, ...)`: `localeCompare` of the keys.
fn sort_unknowns(unknowns: &mut [Unknown]) {
    unknowns.sort_by(|a, b| locale_compare(&unknown_sort_key(a), &unknown_sort_key(b)));
}

/// `stable([...values], item => item.id)`: `localeCompare`.
fn by_id<T>(items: BTreeMap<String, T>) -> Vec<T> {
    let mut items: Vec<(String, T)> = items.into_iter().collect();
    items.sort_by(|a, b| locale_compare(&a.0, &b.0));
    items.into_iter().map(|(_, item)| item).collect()
}

fn relation_id(source: &str, kind: &str, target: &str) -> String {
    format!("{source}\0{kind}\0{target}")
}

/// Map a declaration occurrence reference to its stable logical ArchLens node ID.
pub fn id_of(decl: &DeclRef) -> String {
    format!("{}#{}:{}", decl.file, decl.kind, decl.qualified_name)
}

/// Assemble a complete ArchLens `Analysis` from collected TypeScript evidence and snapshots.
/// `started` is when the caller began on this side, so that `elapsedMs` covers collecting the
/// evidence, as TypeScript's does.
pub fn build_analysis(
    facts: &TypeScriptEvidence,
    raw_snapshot: &Snapshot,
    engine_snapshot: &EngineSnapshot,
    config: &Config,
    started: Instant,
) -> Analysis {
    let (decl_nodes, files) = project_declarations(facts, engine_snapshot, config);
    let (module_nodes, module_edges, module_unknowns) = project_modules(facts);

    let mut nodes_by_id: BTreeMap<String, SourceNode> = BTreeMap::new();
    for node in decl_nodes {
        nodes_by_id.insert(node.id.clone(), node);
    }
    for node in module_nodes {
        nodes_by_id.entry(node.id.clone()).or_insert(node);
    }

    let mut unknowns = module_unknowns;
    unknowns.extend(signature_unavailable_unknowns(facts));

    let node_count = nodes_by_id.len();
    let edge_count = module_edges.len();
    let file_count = files.len();

    let mut analysis = Analysis {
        label: raw_snapshot.label.clone(),
        revision: raw_snapshot.revision.clone(),
        nodes: by_id(nodes_by_id),
        edges: module_edges,
        files,
        unknowns,
        diagnostics: facts.diagnostics.clone(),
        base_url_compatibility: facts.base_url_compatibility.clone(),
        scope: raw_snapshot.scope.clone(),
        scope_note: raw_snapshot.scope_note.clone(),
        inventory: raw_snapshot.inventory.clone().unwrap_or_else(|| {
            let mut paths: Vec<String> = raw_snapshot.files.keys().cloned().collect();
            paths.sort_by(|a, b| js_cmp(a, b));
            paths
        }),
        metrics: AnalysisMetrics {
            files: file_count,
            nodes: node_count,
            edges: edge_count,
            calls: 0,
            resolved_calls: 0,
            elapsed_ms: None,
        },
    };

    project_relations(facts, &mut analysis);
    // Whole milliseconds, as TypeScript writes them. Nothing may key or compare on this.
    analysis.metrics.elapsed_ms = Some((started.elapsed().as_secs_f64() * 1000.0).round() as u64);
    analysis
}

#[cfg(test)]
mod tests {
    use archlens_engine::to_engine_snapshot;
    use archlens_lang_ts::{collect_typescript_evidence_compact, to_ts_program_input};
    use archlens_tsrs::TsProgram;

    use super::*;

    /// TypeScript writes `metrics.elapsedMs` on every analysis, in whole milliseconds.
    #[test]
    fn an_analysis_says_how_long_it_took() {
        let snapshot = Snapshot {
            files: [("a.ts".into(), "export const a = 1;\n".into())].into(),
            ..Default::default()
        };
        let config = Config::default();
        let engine = to_engine_snapshot(&snapshot, &config);
        let program = TsProgram::open(&to_ts_program_input(&engine, None, true)).unwrap();
        let analysis = program.with_session(|session| {
            let evidence =
                collect_typescript_evidence_compact(session, &engine, Vec::new(), None, Vec::new())
                    .unwrap()
                    .evidence;
            build_analysis(&evidence, &snapshot, &engine, &config, Instant::now())
        });
        let written = serde_json::to_value(&analysis.metrics).unwrap();
        assert!(written["elapsedMs"].is_u64(), "{written}");
    }

    #[test]
    fn an_unknown_quotes_160_utf16_units() {
        let source = format!(
            "declare const x: any;\nx[\"{}\"]();\n",
            "\u{1f600}".repeat(100)
        );
        let snapshot = Snapshot {
            files: [("a.ts".into(), source)].into(),
            ..Default::default()
        };
        let config = Config::default();
        let engine = to_engine_snapshot(&snapshot, &config);
        let program = TsProgram::open(&to_ts_program_input(&engine, None, true)).unwrap();
        let analysis = program.with_session(|session| {
            let evidence =
                collect_typescript_evidence_compact(session, &engine, Vec::new(), None, Vec::new())
                    .unwrap()
                    .evidence;
            build_analysis(&evidence, &snapshot, &engine, &config, Instant::now())
        });
        let longest = (analysis.unknowns.iter())
            .map(|unknown| unknown.detail.encode_utf16().count())
            .max();
        assert_eq!(longest, Some(160));
    }
}
