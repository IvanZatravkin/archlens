//! Review result projection, artifact assembly, and stored snapshot conversion.

use std::collections::{BTreeMap, BTreeSet};

mod artifacts;

use archlens_change::decision_identity::canonicalize_decisions;
use archlens_change::diff::compare;
use archlens_change::execution_identity::canonicalize_execution;
use archlens_core::config::UserConfig;
use archlens_core::diagram::model::{DiagramConfig, LinksSource};
use archlens_core::diagram::resolve::resolve_diagrams;
use archlens_core::js::js_cmp;
use archlens_core::model::{
    Analysis, DecisionData, ExecutionData, ExecutionSnapshot, FlowSnapshot, ReviewViewsData,
};
use archlens_core::review_bundle::BundleError;
use archlens_types::Snapshot;
use serde::de::DeserializeOwned;
use serde_json::Value;

/// What one side's program yields. The report reads no decisions.
pub struct SideFacts {
    pub analysis: Analysis,
    pub execution: ExecutionSnapshot,
    pub decisions: Option<FlowSnapshot>,
}

/// Both sides analysed; without a base the head stands for both and is analysed once.
pub struct AnalyzedSides {
    pub base: Option<SideFacts>,
    pub head: SideFacts,
}

/// A configured section, when the value is truthy.
fn section<T: DeserializeOwned>(value: Option<&Value>) -> Result<Option<T>, BundleError> {
    let falsy = |v: &Value| match v {
        Value::Null => true,
        Value::Bool(b) => !b,
        Value::Number(n) => n.as_f64() == Some(0.0),
        Value::String(s) => s.is_empty(),
        _ => false,
    };
    value
        .filter(|v| !falsy(v))
        .map(|v| T::deserialize(v).map_err(|error| BundleError(error.to_string())))
        .transpose()
}

/// `buildViews` up to the change flows. The captured texts are not yet in the review.
/// Diagrams are resolved only where links are given.
pub fn build_views(
    base: &Snapshot,
    head: &Snapshot,
    sides: AnalyzedSides,
    config: &UserConfig,
    renames: &BTreeMap<String, String>,
    links: Option<&[LinksSource]>,
) -> Result<ReviewViewsData, BundleError> {
    let AnalyzedSides {
        base: base_facts,
        head: head_facts,
    } = sides;
    let SideFacts {
        analysis,
        execution: mut head_execution,
        decisions: mut head_decisions,
    } = head_facts;
    let analysis = artifacts::with_artifacts(analysis, head);
    let (base_analysis, base_execution, base_decisions) = match base_facts {
        Some(facts) => (
            Some(artifacts::with_artifacts(facts.analysis, base)),
            facts.execution,
            facts.decisions,
        ),
        None => (None, head_execution.clone(), head_decisions.clone()),
    };
    // Diagrams name what the head captured, so they are resolved before its paths change.
    let diagrams = match links {
        Some(links) => {
            let configured: Option<DiagramConfig> = section(config.diagrams.as_ref())?;
            (configured.is_some() || !links.is_empty())
                .then(|| {
                    let configured = configured.unwrap_or(DiagramConfig {
                        links: None,
                        worker_copies: None,
                        helper_folds: None,
                    });
                    resolve_diagrams(&analysis, head, Some(&head_execution), &configured, links)
                        .map_err(BundleError)
                })
                .transpose()?
        }
        None => None,
    };
    if !renames.is_empty() {
        head_decisions = head_decisions.map(|d| canonicalize_decisions(&d, renames));
        head_execution = canonicalize_execution(&head_execution, renames);
    }
    let base_analysis = base_analysis.as_ref().unwrap_or(&analysis);
    let mut review = compare(base_analysis, &analysis, base, head, config, renames);
    review.tool_version = "0.8.0".into();
    let module_roots: BTreeSet<&str> = base
        .files
        .keys()
        .chain(head.files.keys())
        .filter(|p| !p.contains("node_modules/"))
        .filter_map(|p| p.strip_suffix("/package.json"))
        .collect();
    let mut module_roots: Vec<String> = module_roots.into_iter().map(str::to_owned).collect();
    module_roots.sort_by(|a, b| js_cmp(a, b));
    let note = head.scope_note.clone().unwrap_or_else(|| {
        if head.scope == "fixture" {
            "Synthetic fixture. Not a production repository.".into()
        } else {
            "Partial source capture; not a full project.".into()
        }
    });
    let decisions = base_decisions
        .zip(head_decisions)
        .map(|(base, head)| DecisionData {
            schema_version: 1,
            base,
            head,
        });
    macro_rules! new_review {
        ($($field:ident $storage:ident $facts:path,)+) => {
            ReviewViewsData {
                schema_version: 3,
                history: None,
                workspace: None,
                decisions,
                execution: Some(ExecutionData {
                    schema_version: 1,
                    base: base_execution,
                    head: head_execution,
                }),
                diagrams,
                runtime: None,
                runtime_delta: None,
                $($field: None,)+
                frame_config: section(config.frame.as_ref())?,
                wgsl_config: section(config.wgsl.as_ref())?,
                rust: None,
                change_flows: None,
                initial_function: None,
                module_roots: Some(module_roots),
                title: review.title.clone(),
                review,
                artifacts: artifacts::build_artifacts(base, head, renames),
                inventory_complete: base.scope == "repository" && head.scope == "repository",
                note,
            }
        };
    }
    Ok(archlens_core::with_input_formats!(measured new_review))
}
