mod changes;

pub use changes::git_changes;

use std::io::Read;
use std::path::Path;
use std::rc::Rc;

use archlens_core::config::UserConfig;
use archlens_core::review_bundle::MeasuredInputs;
use archlens_core::workspace::model::HistoryData;
use archlens_core::{FlowSide, ReviewViewsData};
use archlens_engine::graph::Engine;
use archlens_engine::graph::unavailable::{UnavailableProvider, collect_output};
use archlens_evidence::{self as evidence, ChangedFile, Demand, Inputs, query_uses_git_history};
use archlens_report::engine_anchor::{EnabledParsers, OpenEngine, anchor_queries};
use archlens_report_model::doc::ReportDocument;
use archlens_store::git::{GitCaptureError, run_readonly_git};
use archlens_store::git_history::{plan_history, read_git_history_connector};
use archlens_types::graph::ProviderOutput;
use archlens_types::languages::{Collector, language_registry};
use archlens_types::{EngineSnapshot, Snapshot};
use serde_json::Value;

use crate::args::ParsedArgs;
use crate::inputs::RawInputs;
use changes::{cached_git_changes, review_changes};

pub(crate) const QUERY_MAX_BYTES: u64 = 1024 * 1024;

// @topic query-engine-evaluation
pub fn enabled_parsers() -> EnabledParsers {
    EnabledParsers {
        rust: true,
        wgsl: true,
        tree_sitter: language_registry()
            .iter()
            .filter(|entry| entry.collector == Collector::TreeSitter)
            .map(|entry| entry.id.to_string())
            .collect(),
        ..EnabledParsers::default()
    }
}

// @topic query-engine-evaluation
pub fn open_engine<E>(
    snapshot: &EngineSnapshot,
    mut code: Vec<ProviderOutput>,
    demand: &Demand,
    inputs: Inputs<'_>,
    failed: impl Fn(&str, String) -> Result<ProviderOutput, E>,
) -> Result<Engine, E> {
    let outputs = demand
        .collect(snapshot, &code, inputs)
        .map(|(name, result)| result.or_else(|error| failed(name, error)))
        .collect::<Result<Vec<_>, _>>()?;
    code.extend(outputs);
    Ok(evidence::engine(snapshot, code))
}

// @topic query-engine-evaluation
pub struct ReportDemand {
    pub base: Demand,
    pub head: Demand,
    pub history: bool,
    pub values: Vec<archlens_types::graph::ValueRequest>,
}

// @topic query-engine-evaluation
pub fn value_requests<'a>(
    queries: impl IntoIterator<Item = &'a Value>,
) -> Vec<archlens_types::graph::ValueRequest> {
    let families = evidence::families();
    let mut requests = Vec::new();
    let mut external_jsx = false;
    for query in queries {
        external_jsx |= Demand::for_queries([query]).requests_kind("external-jsx");
        // As for needs_project, evaluation owns invalid recipe diagnostics.
        let Ok(collection) = archlens_query::batch_collection(&families, query) else {
            continue;
        };
        requests.extend(collection.values);
        external_jsx |= collection.external_jsx;
    }
    if external_jsx {
        requests.push(archlens_types::graph::ValueRequest {
            query: archlens_types::graph::ValueQuery::ExternalJsx,
            globs: None,
        });
    }
    requests
}

// @topic git-revision-capture
pub fn same_resolved_git_revision(base: Option<&str>, head: Option<&str>) -> bool {
    matches!((base, head), (Some(base), Some(head)) if base == head)
}

impl ReportDemand {
    pub fn for_facts(query: Option<&Value>) -> Self {
        Self {
            base: Demand::default(),
            head: Demand::for_queries(query),
            history: query.is_some_and(query_uses_git_history),
            values: value_requests(query),
        }
    }

    pub fn for_document(doc: &ReportDocument) -> Self {
        let mut head = anchor_queries(doc, FlowSide::Head);
        head.extend(archlens_report::sections::authored_queries(doc));
        let base = anchor_queries(doc, FlowSide::Base);
        Self {
            base: Demand::for_queries(&base),
            head: Demand::for_queries(&head),
            history: head.iter().any(query_uses_git_history),
            values: value_requests(head.iter().chain(&base)),
        }
    }

    pub fn changes(
        &self,
        data: &ReviewViewsData,
        live: Option<(&Path, &Snapshot, &Snapshot)>,
    ) -> Result<Option<Vec<ChangedFile>>, String> {
        let review = &data.review;
        // One Git revision fills both sides. Directory comparisons have no revision IDs.
        if !self.head.changes()
            || same_resolved_git_revision(
                review.base.revision.as_deref(),
                review.head.revision.as_deref(),
            )
        {
            return Ok(None);
        }
        match live {
            Some((repo, base, head)) => git_changes(repo, base, head).map(Some),
            None => Ok(Some(review_changes(data))),
        }
    }

    pub fn cached_changes(
        &self,
        repo: &Path,
        data: &ReviewViewsData,
    ) -> Result<Option<Vec<ChangedFile>>, String> {
        let review = &data.review;
        if !self.head.changes()
            || same_resolved_git_revision(
                review.base.revision.as_deref(),
                review.head.revision.as_deref(),
            )
        {
            return Ok(None);
        }
        cached_git_changes(repo, data).map(Some)
    }

    pub fn open(self, raw: RawInputs, prefix: Option<String>) -> Rc<OpenEngine> {
        Rc::new(move |side, data, snapshot, code| {
            let (demand, runtime, history) = match side {
                FlowSide::Head => (
                    &self.head,
                    self.head
                        .measurements()
                        .then_some(raw.head_runtime.as_ref())
                        .flatten(),
                    data.history.as_ref().zip(prefix.as_deref()),
                ),
                FlowSide::Base => (
                    &self.base,
                    self.base
                        .measurements()
                        .then_some(raw.base_runtime.as_ref())
                        .flatten(),
                    None,
                ),
            };
            if code.is_empty() && history.is_none() && !demand.measurements() && !demand.changes() {
                return None;
            }
            let measured = demand
                .measurements()
                .then(|| MeasuredInputs::for_side(data, raw.base_coverage.as_ref(), side));
            let inputs = Inputs {
                history,
                runtime,
                measured: measured.as_ref(),
                changed: raw.changed.as_deref().filter(|_| side == FlowSide::Head),
                extra: None,
            };
            Some(
                open_engine(snapshot, code, demand, inputs, |name, error| {
                    Ok::<_, std::convert::Infallible>(collect_output(
                        &mut UnavailableProvider::new(name, error),
                        snapshot,
                    ))
                })
                .unwrap(),
            )
        })
    }
}

// @topic git-history-parsing
pub fn history_limit(args: &ParsedArgs) -> Result<f64, String> {
    if args.flag("history-limit") && args.non_empty("history-limit").is_none() {
        return Err("--history-limit needs a count from 1 to 10000.".to_string());
    }
    let Some(value) = args.non_empty("history-limit") else {
        return Ok(200.0);
    };
    let count = value
        .parse::<u32>()
        .ok()
        .filter(|count| (1..=10000).contains(count))
        .ok_or("--history-limit must be an integer from 1 to 10000.")?;
    Ok(f64::from(count))
}

// @topic query-engine-evaluation
pub fn read_query(input: &str) -> Result<Value, String> {
    let text = if let Some(path) = input.strip_prefix('@') {
        if path.is_empty() {
            return Err("A query file path must follow '@'.".to_string());
        }
        let meta = std::fs::metadata(path)
            .map_err(|error| format!("Cannot read query {path}: {error}"))?;
        if !meta.is_file() {
            return Err(format!("Cannot read query {path}: not a regular file"));
        }
        if meta.len() > QUERY_MAX_BYTES {
            return Err(format!("Query {path} exceeds the 1048576 byte cap"));
        }
        let mut bytes = Vec::new();
        std::fs::File::open(path)
            .map_err(|error| format!("Cannot read query {path}: {error}"))?
            .take(QUERY_MAX_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|error| format!("Cannot read query {path}: {error}"))?;
        if bytes.len() as u64 > QUERY_MAX_BYTES {
            return Err(format!("Query {path} exceeds the 1048576 byte cap"));
        }
        String::from_utf8(bytes).map_err(|error| format!("Query {path} is not UTF-8: {error}"))?
    } else {
        if input.len() as u64 > QUERY_MAX_BYTES {
            return Err("Query exceeds the 1048576 byte cap".to_string());
        }
        input.to_string()
    };
    serde_json::from_str(&text).map_err(|error| format!("Invalid query JSON: {error}"))
}

fn git_prefix(repo: &Path) -> Result<String, String> {
    let prefix =
        run_readonly_git(repo, &["rev-parse", "--show-prefix"], None).map_err(git_error)?;
    Ok(String::from_utf8_lossy(&prefix)
        .trim_end_matches('\n')
        .to_string())
}

// @topic git-history-parsing
pub fn git_history(
    repo: &Path,
    base: &str,
    head: &str,
    limit: f64,
) -> Result<(HistoryData, String), String> {
    let prefix = git_prefix(repo)?;
    let plan = plan_history(repo, base, head, limit, 80.0)?;
    let history =
        read_git_history_connector(plan, &UserConfig::default(), None, &mut |_, _, _| {}, None)?
            .facts
            .ok_or("Git history returned no facts.")?;
    Ok((history, prefix))
}

fn git_error(error: GitCaptureError) -> String {
    error.to_string()
}

#[cfg(test)]
mod tests {
    use super::value_requests;
    use archlens_types::graph::ValueQuery;
    use serde_json::json;

    #[test]
    fn value_requests_include_external_jsx_for_extension_and_jsx_sites_only() {
        let has_external_jsx = |q| {
            value_requests([&q])
                .iter()
                .any(|req| req.query == ValueQuery::ExternalJsx)
        };
        assert!(has_external_jsx(
            json!([["extensions", {"kind": "external-jsx"}]])
        ));
        assert!(has_external_jsx(json!([["sites", {"kind": "jsx"}]])));
        assert!(has_external_jsx(json!([
            ["files", "src/**/*.tsx"],
            ["sites", {}]
        ])));
        assert!(!has_external_jsx(json!([
            ["files", "**/*.ts"],
            ["cycles", {}]
        ])));
        assert!(!has_external_jsx(json!([["files", "**/*.ts"], ["links"]])));
    }
}
