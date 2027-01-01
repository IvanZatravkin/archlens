mod activity;
mod plan;

use std::io::{Read, Write};
use std::path::Path;
use std::time::Instant;

use archlens_core::FlowSide;
use archlens_engine::to_engine_snapshot;
use archlens_evidence::{self as evidence, Demand, Inputs};
use archlens_query::{BatchStore, batch_collection};
use archlens_report::engine_anchor::{ReportCheckOptions, code_outputs};
use archlens_report::ts_scope::with_report_compiler;
use archlens_store::git::read_review_git;
use archlens_types::graph::{ProviderOutput, ValueQuery, ValueRequest};
use archlens_types::{Config, EngineSnapshot};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::args::{OptionKind, parse_args};
use crate::inputs::{LoadBundleInputsOptions, capture_context, load_cli_bundle_inputs};
use crate::query::{
    QUERY_MAX_BYTES, enabled_parsers, git_changes, git_history, open_engine,
    same_resolved_git_revision,
};

const BUILD: &str = env!("ARCHLENS_SOURCE_SHA256");

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Question {
    id: String,
    query: Value,
    #[serde(rename = "use", default)]
    usage: Usage,
}

#[derive(Deserialize, Default)]
enum Usage {
    #[default]
    #[serde(rename = "search")]
    Search,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Capture {
    repo: String,
    head: String,
    base: Option<String>,
    inputs: Option<String>,
    project: Option<String>,
    history_limit: Option<u32>,
    history_mode: Option<activity::HistoryModeArg>,
    max_commit_files: Option<usize>,
    tables: Option<Vec<activity::DataTableArg>>,
    llvm_cov: Option<activity::CoverageArg>,
    jest: Option<activity::CoverageArg>,
    tag_dimensions: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    version: String,
    build: String,
    capture: Capture,
    questions: Vec<Question>,
}

#[derive(Serialize)]
struct Answer<'a> {
    id: &'a str,
    counts: Vec<usize>,
    #[serde(flatten)]
    result: archlens_query::QueryResult,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Reply<'a> {
    version: &'static str,
    build: &'static str,
    snapshot: String,
    plan: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    plan_reason: Option<String>,
    results: Vec<Answer<'a>>,
    errors: [String; 0],
    exit: u8,
}

struct ViewGroup {
    kinds: Vec<&'static str>,
    demand: Demand,
    questions: Vec<usize>,
    code: bool,
    plan: plan::GroupPlan,
}

pub(super) fn run(args: &[String]) -> Result<(), String> {
    let started = Instant::now();
    phase("start", started);
    let parsed = parse_args(args, &[("batch", OptionKind::String)])?;
    if parsed.values("batch").len() != 1 || args.iter().any(|arg| arg == "--") {
        return Err("--batch cannot be repeated or combined with other options.".into());
    }
    let raw = read_input(parsed.value("batch").ok_or("--batch needs '-' or @file.")?)?;
    let request: Request =
        serde_json::from_slice(&raw).map_err(|e| format!("Invalid batch JSON: {e}"))?;
    let result = execute(&request, started)?;
    let output = serde_json::to_string(&result).map_err(|error| error.to_string())?;
    phase("write", started);
    let mut stdout = std::io::stdout().lock();
    writeln!(stdout, "{output}").map_err(|error| error.to_string())?;
    stdout.flush().map_err(|error| error.to_string())?;
    phase("end", started);
    Ok(())
}

fn read_input(source: &str) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    if source == "-" {
        std::io::stdin()
            .take(QUERY_MAX_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|error| format!("Cannot read batch input: {error}"))?;
    } else if let Some(path) = source.strip_prefix('@') {
        if path.is_empty() {
            return Err("A batch file path must follow '@'.".into());
        }
        let metadata = std::fs::metadata(path)
            .map_err(|error| format!("Cannot read batch input {path}: {error}"))?;
        if !metadata.is_file() {
            return Err(format!(
                "Cannot read batch input {path}: not a regular file"
            ));
        }
        if metadata.len() > QUERY_MAX_BYTES {
            return Err("Batch input exceeds the 1048576 byte cap.".into());
        }
        std::fs::File::open(path)
            .and_then(|file| file.take(QUERY_MAX_BYTES + 1).read_to_end(&mut bytes))
            .map_err(|error| format!("Cannot read batch input {path}: {error}"))?;
    } else {
        return Err("--batch needs '-' or @file.".into());
    }
    if bytes.len() as u64 > QUERY_MAX_BYTES {
        return Err("Batch input exceeds the 1048576 byte cap.".into());
    }
    Ok(bytes)
}

// Keep the standalone file inventory and the evidence sources visible to each
// query. Asking for code suppresses repository rows for the corresponding modules.
fn view_groups(request: &Request) -> Result<Vec<ViewGroup>, String> {
    if request.version != "batch-1" || request.build != BUILD {
        return Err("Expected batch-1 and the build printed by archlens query --help.".into());
    }
    let capture = &request.capture;
    if [&capture.repo, &capture.head]
        .into_iter()
        .chain(capture.base.iter())
        .chain(capture.inputs.iter())
        .chain(capture.project.iter())
        .any(|s| s.trim().is_empty())
        || !(1..=10000).contains(&capture.history_limit.unwrap_or(200))
    {
        return Err("Capture values must be nonblank and historyLimit must be 1 to 10000.".into());
    }
    if let Some(project) = capture.project.as_deref() {
        archlens_core::util::assert_path(project)?;
    }
    activity::validate_capture(capture)?;
    if request.questions.is_empty() {
        return Err("Supply at least one question.".into());
    }
    let mut ids = std::collections::HashSet::new();
    let families = evidence::families();
    let mut groups: Vec<ViewGroup> = Vec::new();
    for (index, question) in request.questions.iter().enumerate() {
        let Question {
            id,
            query,
            usage: Usage::Search,
        } = question;
        if id.trim().is_empty() || !ids.insert(id) {
            return Err(format!(
                "Question {} needs a unique nonblank id.",
                index + 1
            ));
        }
        let invalid =
            |error: archlens_query::QueryError| format!("{id}: {}: {}", error.code, error.message);
        let mut kinds: Vec<_> = archlens_query::requested_families(&families, query)
            .map_err(invalid)?
            .into_iter()
            .map(|family| family.kind)
            .collect();
        kinds.sort_unstable();
        kinds.dedup();
        let demand = Demand::for_queries([query]);
        let files_only = plan::files_only(&families, &demand, query).map_err(invalid)?;
        let code = capture.inputs.is_some() || demand.code() || !files_only;
        let collection = batch_collection(&families, query).map_err(invalid)?;
        let inputs_forced = files_only && !demand.code() && capture.inputs.is_some();
        if let Some(group) = groups
            .iter_mut()
            .find(|g| g.code == code && g.kinds == kinds)
        {
            group.questions.push(index);
            group.plan.record(id, code, inputs_forced, collection);
        } else {
            let mut group_plan = plan::GroupPlan::default();
            group_plan.record(id, code, inputs_forced, collection);
            groups.push(ViewGroup {
                kinds,
                demand,
                questions: vec![index],
                code,
                plan: group_plan,
            });
        }
    }
    Ok(groups)
}

fn value_requests(groups: &[ViewGroup]) -> Vec<ValueRequest> {
    let mut values: Vec<_> = groups
        .iter()
        .flat_map(|g| g.plan.values.iter().cloned())
        .collect();
    if groups
        .iter()
        .any(|g| g.plan.external_jsx || g.demand.requests_kind("external-jsx"))
    {
        values.push(ValueRequest {
            query: ValueQuery::ExternalJsx,
            globs: None,
        });
    }
    values
}

fn execute(request: &Request, started: Instant) -> Result<Reply<'_>, String> {
    let groups = view_groups(request)?;
    let capture = &request.capture;
    let repo = Path::new(&capture.repo);
    let config = Config::default();
    let head = read_review_git(repo, &capture.head, &config).map_err(|error| error.to_string())?;
    let snapshot = to_engine_snapshot(&head, &config);
    let needs_history = groups.iter().any(|group| group.demand.history_with_base());
    let needs_changes = groups.iter().any(|group| group.demand.changes());
    let history = capture
        .base
        .as_deref()
        .filter(|_| needs_history)
        .map(|base| {
            git_history(
                repo,
                base,
                head.revision.as_deref().expect("Git revision"),
                f64::from(capture.history_limit.unwrap_or(200)),
            )
        })
        .transpose()?;
    let context = capture_context(&head, Some("head"), false, capture.inputs.is_some());
    let loaded = load_cli_bundle_inputs(LoadBundleInputsOptions {
        inputs_path: capture.inputs.as_deref(),
        inputs_base_path: None,
        head_context: &context,
        base_context: Some(&context),
        allow_revision_mismatch: false,
        allow_external_inputs: false,
        require_inputs_for_base: false,
        repo_path: Some(repo),
        base_revision: capture.base.as_deref(),
        head_revision: head.revision.as_deref(),
    })?;
    let changed_base = history
        .as_ref()
        .and_then(|(data, _)| data.base.as_deref())
        .or(capture.base.as_deref())
        .filter(|_| needs_changes)
        .map(|base| read_review_git(repo, base, &config).map_err(|error| error.to_string()))
        .transpose()?;
    let changed = changed_base
        .filter(|base| {
            !same_resolved_git_revision(base.revision.as_deref(), head.revision.as_deref())
        })
        .map(|base| git_changes(repo, &base, &head))
        .transpose()?;
    phase("capture", started);
    let code_views = groups.iter().filter(|group| group.code).count();
    let decision = plan::choose_plan(&groups, capture.inputs.is_some());
    let code = if code_views == 0 {
        Vec::new()
    } else if !decision.rust_paths.is_empty() {
        archlens_report::engine_anchor::rust_modules_output(
            &snapshot,
            &decision.rust_paths,
            &enabled_parsers(),
        )
    } else {
        with_report_compiler(
            &snapshot,
            FlowSide::Head,
            capture.project.as_deref(),
            None,
            |compiler| {
                let compiler = if decision.plan != "full" {
                    compiler.imports_only()
                } else {
                    compiler
                };
                let options = ReportCheckOptions {
                    parsers: enabled_parsers(),
                    values: value_requests(&groups),
                    ..ReportCheckOptions::default()
                };
                code_outputs(None, &compiler, Some(&options))
            },
        )
    };
    phase("collect", started);
    let extra_data = activity::prepare_extra(repo, capture, head.revision.as_deref(), &groups)?;
    let extra = extra_data.as_extra();
    let inputs = Inputs {
        history: history
            .as_ref()
            .map(|(data, prefix)| (data, prefix.as_str())),
        measured: Some(&loaded.measured),
        runtime: loaded.runtime.as_ref().map(|runtime| &runtime.head),
        changed: changed.as_deref(),
        extra: extra.as_ref(),
    };
    let results = answers(
        &request.questions,
        &snapshot,
        groups,
        code,
        inputs,
        code_views,
    )?;
    Ok(Reply {
        version: "batch-1",
        build: BUILD,
        snapshot: head.revision.ok_or("No resolved head.")?,
        plan: decision.plan,
        plan_reason: decision.reason,
        results,
        errors: [],
        exit: 0,
    })
}

fn answers<'a>(
    questions: &'a [Question],
    snapshot: &EngineSnapshot,
    groups: Vec<ViewGroup>,
    mut code: Vec<ProviderOutput>,
    inputs: Inputs<'_>,
    mut code_views: usize,
) -> Result<Vec<Answer<'a>>, String> {
    let mut results: Vec<_> = (0..questions.len()).map(|_| None).collect();
    for group in groups {
        let view_code = if group.code {
            code_views -= 1;
            if code_views == 0 {
                std::mem::take(&mut code)
            } else {
                code.clone()
            }
        } else {
            Vec::new()
        };
        let view_inputs = Inputs {
            history: inputs.history.filter(|_| group.demand.history_with_base()),
            changed: inputs.changed.filter(|_| group.demand.changes()),
            measured: inputs.measured,
            runtime: inputs.runtime,
            extra: inputs.extra,
        };
        let engine = open_engine(
            snapshot,
            view_code,
            &group.demand,
            view_inputs,
            |_, error| Err(error),
        )?;
        let store = BatchStore::new(&engine);
        for index in group.questions {
            let q = &questions[index];
            let (result, counts) = store
                .run(&q.query)
                .map_err(|e| format!("{}: {}: {}", q.id, e.code, e.message))?;
            results[index] = Some(Answer {
                id: &q.id,
                counts,
                result,
            });
        }
    }
    results
        .into_iter()
        .collect::<Option<_>>()
        .ok_or_else(|| "Incomplete batch.".into())
}

fn phase(name: &str, started: Instant) {
    if std::env::var("ARCHLENS_BATCH_TIMINGS").as_deref() == Ok("1") {
        let us = if name == "start" {
            0
        } else {
            started.elapsed().as_micros()
        };
        eprintln!("batch {name} {us}");
    }
}
