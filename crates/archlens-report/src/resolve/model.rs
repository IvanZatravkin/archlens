use archlens_core::ReviewViewsData;
use indexmap::{IndexMap, IndexSet};

use super::elements::Resolver;
use crate::check::{CheckState, check_report};
use crate::engine_anchor::ReportCheckOptions;
use crate::facts::{ReportFacts, report_facts};
use crate::resolution::{maps, non_null, truthy_text};
use crate::section::Resolution;
use archlens_report_model::doc::{Raw, ReportDocument, ReportFileError};
use archlens_report_model::js_raw::{js_string, not_a_function};
use archlens_report_model::model::{
    ChangeStatus, FindingLevel, ProofLevel, ReportModel, ReportResult, ReportSources,
    StrictArrowCounts, UncoveredFile, syntactic_language_of,
};

fn count_strict_arrows(state: &CheckState) -> StrictArrowCounts {
    let mut verified = 0;
    let mut syntactic = IndexMap::new();
    for picture in state.pictures.values() {
        for arrow in picture.arrow_proofs.values() {
            match arrow.proof {
                ProofLevel::VerifiedTs | ProofLevel::VerifiedMessage | ProofLevel::IrWgsl => {
                    verified += 1;
                }
                proof => {
                    if let Some(language) = syntactic_language_of(proof) {
                        *syntactic.entry(language).or_insert(0) += 1;
                    }
                }
            }
        }
    }
    StrictArrowCounts {
        verified,
        syntactic,
    }
}

// @topic report-claim-checking
/// Checks a report against a review bundle and, when nothing fails (or `preview_on_fault` previews
/// faults), resolves it into the presenters' model.
pub fn resolve_report(
    input: &ReportDocument,
    data: &ReviewViewsData,
    options: Option<&ReportCheckOptions>,
) -> Result<ReportResult, ReportFileError> {
    let facts = report_facts(data);
    let state = check_report(input, &facts, options)?;
    let strict = options.and_then(|o| o.strict) == Some(true);
    let any = |level| state.findings.iter().any(|f| f.level == level);
    let ok = !any(FindingLevel::Fail) && (!strict || !any(FindingLevel::Unknown));
    let strict_arrow_counts = strict.then(|| count_strict_arrows(&state));
    let only_fault_failures = any(FindingLevel::Fail)
        && state
            .findings
            .iter()
            .enumerate()
            .all(|(i, f)| f.level != FindingLevel::Fail || state.fault_findings.contains(&i))
        && (!strict || !any(FindingLevel::Unknown));
    let preview = options.and_then(|o| o.preview_on_fault) == Some(true);
    let model = if ok || (preview && only_fault_failures) {
        Some(resolve_model(&state, &facts, options, ok)?)
    } else {
        None
    };
    Ok(ReportResult {
        findings: state.findings,
        ok,
        model,
        strict_arrow_counts,
    })
}

fn resolve_model(
    state: &CheckState,
    facts: &ReportFacts<'_>,
    options: Option<&ReportCheckOptions>,
    ok: bool,
) -> Result<ReportModel, ReportFileError> {
    let doc = &state.doc.root;
    let data = facts.data;
    let lanes_raw = maps(doc.get("lanes"), "(doc.lanes ?? [])")?;
    let mut resolver = Resolver::new(state, options, facts, lanes_raw);
    let lanes = resolver.lanes()?;
    resolver.types();
    let mut pictures = Vec::new();
    for pic in maps(doc.get("pictures"), "(doc.pictures ?? [])")? {
        pictures.push(resolver.picture(pic)?);
    }
    let (mut snippets, mut panels) = resolver.into_parts();

    let sections = state.sections.resolve(
        doc,
        Resolution {
            facts,
            panels: &mut panels,
            snippets: &mut snippets,
        },
    )?;

    let mut used = snippets.take_used();
    for c in &facts.changed {
        if c.status != ChangeStatus::Added {
            used[0].insert(c.previous_path.as_ref().unwrap_or(&c.file).clone());
        }
        if c.status != ChangeStatus::Removed {
            used[1].insert(c.file.clone());
        }
    }
    let texts = |files: &IndexSet<String>, sources: &IndexMap<String, String>| {
        files
            .iter()
            .filter_map(|file| Some((file.clone(), sources.get(file)?.clone())))
            .collect::<IndexMap<_, _>>()
    };
    let sources = ReportSources {
        base: texts(&used[0], &data.review.sources.base),
        head: texts(&used[1], &data.review.sources.head),
    };
    let revision = |revision: &Option<String>| {
        revision
            .clone()
            .filter(|r| !r.is_empty())
            .unwrap_or_else(|| "directory".into())
    };
    let also = doc.get("also").and_then(Raw::as_map);
    let terms = match non_null(doc, "terms") {
        None => Vec::new(),
        Some(Raw::List(list)) => list.items.clone(),
        // An empty string passes the checks, and only `render` needs a list: `render_text` refuses it.
        Some(Raw::Str(text)) if text.is_empty() => Vec::new(),
        other => return Err(not_a_function(other, "model.terms", "forEach")),
    };
    Ok(ReportModel {
        title: non_null(doc, "title")
            .map_or_else(|| "Change report".into(), |v| js_string(Some(v))),
        lead: truthy_text(doc, "lead"),
        note: truthy_text(doc, "note"),
        base_revision: revision(&data.review.base.revision),
        head_revision: revision(&data.review.head.revision),
        fingerprint: doc.get("fingerprint").map(|v| js_string(Some(v))),
        revision: doc.get("revision").map(|v| js_string(Some(v))),
        terms,
        types: state.types.clone(),
        lanes,
        pictures,
        sections,
        panels,
        also: state
            .uncovered
            .iter()
            .map(|file| UncoveredFile {
                file: file.clone(),
                stat: facts
                    .changed
                    .iter()
                    .rev()
                    .find(|c| c.file == *file)
                    .map_or_else(String::new, |c| c.stat.clone()),
                caption: also.and_then(|a| truthy_text(a, file)),
            })
            .collect(),
        changed_files: facts.changed.clone(),
        sources,
        preview_faults: (!ok).then_some(true),
        strict: (options.and_then(|o| o.strict) == Some(true)).then_some(true),
    })
}
