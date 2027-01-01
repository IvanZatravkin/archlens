//! Pure revision comparison (`compare`): canonical deltas, impact, findings, and fingerprint.
//! Mirrors `src/core/diff.ts`.

mod deltas;
mod findings;
mod fingerprint;
mod impact;
#[cfg(test)]
mod tests;

use std::collections::BTreeMap;

use archlens_types::Snapshot;

use archlens_core::config::UserConfig;
use archlens_core::model::{
    Analysis, AnalysisMeta, Review, ReviewPolicy, ReviewSources, ReviewSummary, ReviewUnknowns,
    WorkerEntryInfo,
};

pub fn compare(
    base: &Analysis,
    head: &Analysis,
    base_source: &Snapshot,
    head_source: &Snapshot,
    config: &UserConfig,
    renames: &BTreeMap<String, String>,
) -> Review {
    let mut deltas = deltas::build(base, head, renames);
    let graph = impact::apply(&mut deltas.nodes, &deltas.edges);
    let findings = findings::collect(base, head, &deltas, &graph, config, renames);
    let fingerprint = fingerprint::calculate(base_source, head_source, config, renames);
    let head_unknowns = canonical_head_unknowns(head, &deltas.canonical);
    let summary = summary(&deltas.nodes, &deltas.edges, &deltas.files);
    let limitations = limitations(base, head);

    Review {
        schema_version: 1,
        tool_version: "0.2.1".to_string(),
        policy: Some(ReviewPolicy {
            rules: config.rules.clone().unwrap_or_default(),
        }),
        title: format!("{} \u{2190} {}", head.label, base.label),
        fingerprint,
        base: AnalysisMeta::from(base),
        head: AnalysisMeta::from(head),
        nodes: deltas.nodes,
        edges: deltas.edges,
        files: deltas.files,
        findings,
        unknowns: ReviewUnknowns {
            base: base.unknowns.clone(),
            head: head_unknowns,
        },
        // The caller moves the captured texts in, so that they are held once.
        sources: ReviewSources::default(),
        sources_shared: false,
        summary,
        limitations,
    }
}

fn canonical_head_unknowns(
    head: &Analysis,
    canonical: &deltas::CanonicalIds<'_>,
) -> Vec<archlens_core::model::Unknown> {
    head.unknowns
        .iter()
        .map(|gap| {
            let mut g = gap.clone();
            if let Some(Some(ref we)) = g.worker_entry {
                g.worker_entry = Some(Some(WorkerEntryInfo {
                    owner: canonical.id(&we.owner),
                    specifier: we.specifier.clone(),
                }));
            }
            g
        })
        .collect()
}

fn summary(
    nodes: &[archlens_core::model::NodeDelta],
    edges: &[archlens_core::model::EdgeDelta],
    files: &[archlens_core::model::FileDelta],
) -> ReviewSummary {
    ReviewSummary {
        changed_files: files.iter().filter(|f| f.status != "unchanged").count(),
        formatting_only: files.iter().filter(|f| f.formatting_only).count(),
        changed_symbols: nodes
            .iter()
            .filter(|n| n.node.kind != "file" && n.status != "unchanged")
            .count(),
        added_edges: edges.iter().filter(|e| e.status == "added").count(),
        removed_edges: edges.iter().filter(|e| e.status == "removed").count(),
        impacted_unchanged: nodes
            .iter()
            .filter(|n| n.node.kind != "file" && n.impact)
            .count(),
    }
}

fn limitations(base: &Analysis, head: &Analysis) -> Vec<String> {
    let mut limitations = vec![
        "Static, observed relationships — not complete runtime control or data flow.".to_string(),
    ];
    if base
        .unknowns
        .iter()
        .any(|u| u.kind == "signature-unavailable")
        || head
            .unknowns
            .iter()
            .any(|u| u.kind == "signature-unavailable")
    {
        limitations.push("Some signatures could not be rendered by the native compiler. Declared source is retained; inferred contracts and signature comparisons at those sites are unavailable. See signature-unavailable observations.".to_string());
    }
    if base.base_url_compatibility.is_some() || head.base_url_compatibility.is_some() {
        limitations.push("Captured baseUrl uses TypeScript 5.9 lookup compatibility through the pinned native compiler; this does not establish target compiler or runtime behavior.".to_string());
    }
    limitations.extend([
        "Virtual/interface dispatch resolves declared targets; callbacks, MobX reactions, worker message routing, reflection and WASM internals are not reconstructed.".to_string(),
        "Impact traversal uses the union of base/head relationships, bounded to five hops; it is a review aid, not a proof of runtime effects.".to_string(),
        "Export/signature changes are review prompts, not a TypeScript assignability or semantic-compatibility verdict.".to_string(),
        "The analyzer includes tracked JS/TS independently of tsconfig include/exclude; compilerOptions are used for resolution. Project references are not built.".to_string(),
        "External dependencies are not executed or installed. Unavailable declarations can weaken inferred signatures and call resolution.".to_string(),
        "Only Git-detected file renames are canonicalized; symbol moves/renames are shown as removal plus addition.".to_string(),
        "JSON/resource semantics, shader behavior, tests passing, visual acceptance, and feature completeness require separate validation.".to_string(),
    ]);
    limitations
}
