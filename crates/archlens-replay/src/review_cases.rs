//! The Rust side of the review comparison (`scripts/rust-review-parity.cjs`): writing a saved review
//! again, and answering the calls recorded from today's tests.
//!
//! `review rewrite <from> <to> <viewer dir> <elk.js>` and `review calls <calls.jsonl> <answers.jsonl>`.

use std::fs;
use std::io::{BufRead, BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};

use archlens_change::change_queries::{configuration_path, folded_files, preferred_site};
use archlens_change::change_route::route_node_ids;
use archlens_change::decision_evaluate::{DecisionValue, bind_call, evaluate, truth, unknown};
use archlens_core::config::{UserConfig, validate_config_value};
use archlens_core::connectors::checks::CaptureContext;
use archlens_core::connectors::flows::parse_authored_flows;
use archlens_core::diagram::mermaid::read_mermaid;
use archlens_core::diagram::model::{DiagramConfig, LinksSource};
use archlens_core::diagram::resolve::resolve_diagrams;
use archlens_core::glob_set::GlobSet;
use archlens_core::{
    Analysis, CallBinding, DecisionExpression, EdgeDelta, ExecutionSnapshot, FlowFunction,
    ReviewViewsData,
};
use archlens_review::tree_partition::{partition_records, with_repository};
use archlens_store::git_history::{
    HistoryPlan, parse_name_status, parse_numstat, plan_history, read_git_history_connector,
    read_history,
};
use archlens_store::local_inputs::{read_local_flows_file, read_local_links_connectors};
use archlens_store::read_review_report;
use archlens_store::review_page::{
    HtmlOptions, PageOptions, STRING_LIMIT, ViewerAssets, safe_json, write_page, write_review_html,
};
use archlens_store::review_writer::{WrittenReview, write_review_tree};
use archlens_types::snapshot::Snapshot;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

pub fn run(args: &[String]) -> Result<(), String> {
    match args {
        [command, from, to, viewer, elk] if command == "rewrite" => {
            let assets = viewer_assets(Path::new(viewer), Path::new(elk))?;
            rewrite(Path::new(from), Path::new(to), &assets)
        }
        [command, from, to] if command == "calls" => calls(Path::new(from), Path::new(to)),
        _ => Err("Usage: review rewrite <from> <to> <viewer dir> <elk.js> | \
                  review calls <calls> <answers>"
            .to_string()),
    }
}

/// The files today's page is made of, read at run time and kept for the rest of the process.
fn viewer_assets(viewer: &Path, elk: &Path) -> Result<ViewerAssets, String> {
    let text = |file: &Path| {
        fs::read_to_string(file)
            .map(|text| &*text.leak())
            .map_err(|error| format!("{}: {error}", file.display()))
    };
    Ok(ViewerAssets {
        bundle: text(&viewer.join("bundle.js"))?,
        style: text(&viewer.join("style.css"))?,
        shell: text(&viewer.join("shell.html"))?,
        elk: text(elk)?,
    })
}

fn rewrite(from: &Path, to: &Path, assets: &ViewerAssets) -> Result<(), String> {
    let mut data = read_review_report(from)
        .map_err(|error| error.to_string())?
        .data;
    let written = write_review_tree(to, &mut data).map_err(|error| error.to_string())?;
    // A page that is refused is then absent, which the comparison of the two folders reports.
    write_review_html(to, &data, &written, assets, HtmlOptions::default())
        .map_err(|error| error.to_string())?;
    Ok(())
}

/// One answer per call: `ok`, `error` with today's kind of message, or `missing` with the reason.
fn calls(from: &Path, to: &Path) -> Result<(), String> {
    let input = BufReader::new(fs::File::open(from).map_err(|error| error.to_string())?);
    let mut out = BufWriter::new(fs::File::create(to).map_err(|error| error.to_string())?);
    for line in input.lines() {
        let line = line.map_err(|error| error.to_string())?;
        let call: Value = serde_json::from_str(&line).map_err(|error| error.to_string())?;
        if let Some(cwd) = call["cwd"].as_str() {
            // A test may have removed the folder it ran in; its calls then name absolute paths.
            let _ = std::env::set_current_dir(cwd);
        }
        let name = call["fn"].as_str().unwrap_or_default();
        let args = &call["args"];
        let mut answer = match out_of_reach(name, args) {
            Some(reason) => json!({ "missing": reason }),
            None => match answer(name, args) {
                None => json!({ "missing": format!("no Rust function answers {name}") }),
                Some(Ok(value)) => json!({ "ok": value }),
                Some(Err(error)) => json!({ "error": error }),
            },
        };
        answer["id"] = call["id"].clone();
        writeln!(out, "{answer}").map_err(|error| error.to_string())?;
    }
    out.flush().map_err(|error| error.to_string())
}

fn read<T: DeserializeOwned>(value: &Value) -> Result<T, String> {
    serde_json::from_value(value.clone())
        .map_err(|error| format!("argument does not read: {error}"))
}

/// `Value` of `src/decision/model.ts`.
fn decision_value(value: &Value) -> DecisionValue {
    match value["kind"].as_str() {
        Some("undefined") => DecisionValue::Undefined,
        Some("scalar") => DecisionValue::Scalar(value["value"].clone()),
        Some("object") => DecisionValue::Object {
            fields: value["fields"]
                .as_object()
                .into_iter()
                .flatten()
                .map(|(key, field)| (key.clone(), decision_value(field)))
                .collect(),
            unknown_fields: value
                .get("unknownFields")
                .map(|other| Box::new(decision_value(other))),
        },
        _ => unknown(value["reason"].as_str().unwrap_or_default()),
    }
}

fn decision_json(value: &DecisionValue) -> Value {
    match value {
        DecisionValue::Unknown { reason } => json!({ "kind": "unknown", "reason": reason }),
        DecisionValue::Undefined => json!({ "kind": "undefined" }),
        DecisionValue::Scalar(scalar) => json!({ "kind": "scalar", "value": scalar }),
        DecisionValue::Object {
            fields,
            unknown_fields,
        } => {
            let fields: serde_json::Map<String, Value> = fields
                .iter()
                .map(|(key, field)| (key.clone(), decision_json(field)))
                .collect();
            let mut out = json!({ "kind": "object", "fields": fields });
            if let Some(other) = unknown_fields {
                out["unknownFields"] = decision_json(other);
            }
            out
        }
    }
}

/// Why a call of a ported function cannot be answered with these arguments.
fn out_of_reach(name: &str, args: &Value) -> Option<&'static str> {
    match name {
        "connectors/git-history.readHistory" | "connectors/git-history.readGitHistoryConnector"
            if args[4]["structural"].as_bool() == Some(true) =>
        {
            Some("a structural history needs each commit analysed, which Rust cannot do here yet")
        }
        "core/html-export.renderReportHtml" if args[0] != "review" => {
            Some("only the review page is ported")
        }
        "core/html-export.renderReportHtml" if !args[2]["modelDigest"].is_string() => {
            Some("the Rust page always names its report's digest")
        }
        _ => None,
    }
}

fn partitioned(mut data: ReviewViewsData) -> Result<Value, String> {
    let folders = serde_json::to_value(partition_records(&data).iter().collect::<Vec<_>>())
        .map_err(|error| error.to_string())?;
    let repository = with_repository(&mut data, |repository| {
        // `delete repository.history`: the history is lent out with the containers.
        serde_json::to_value(repository)
    })
    .map_err(|error| error.to_string())?;
    Ok(json!({ "repository": repository, "folders": folders }))
}

/// The options of a page as the recorder passes them: today's, then what today's code reads from
/// its process: the viewer's files and `ARCHLENS_UNCOMPRESSED`.
fn page_inputs(today: &Value, process: &Value) -> Result<(ViewerAssets, usize, bool), String> {
    let file = |key: &str| PathBuf::from(process[key].as_str().unwrap_or_default());
    let assets = viewer_assets(&file("viewer"), &file("elk"))?;
    let limit = today["stringLimit"]
        .as_u64()
        .map_or(STRING_LIMIT, |limit| limit as usize);
    Ok((assets, limit, process["uncompressed"] == true))
}

fn report_html(args: &Value) -> Result<Value, String> {
    let (assets, string_limit, uncompressed) = page_inputs(&args[2], &args[3])?;
    let options = PageOptions {
        model_digest: args[2]["modelDigest"].as_str().unwrap_or_default(),
        local_api: args[2]["localApi"] == true,
        string_limit,
        uncompressed,
    };
    let mut page = Vec::new();
    write_page(&mut page, &args[1], &assets, &options).map_err(|error| error.to_string())?;
    String::from_utf8(page)
        .map(Value::from)
        .map_err(|error| error.to_string())
}

/// Writes beside nothing of the test's own, and names the test's folder in a refusal.
fn review_html(args: &Value) -> Result<Value, String> {
    let (assets, string_limit, uncompressed) = page_inputs(&args[2], &args[3])?;
    let data: ReviewViewsData = read(&args[1]["data"])?;
    let written = WrittenReview {
        digest: args[1]["digest"].as_str().unwrap_or_default().to_string(),
        json_chars: args[1]["jsonChars"].as_u64().unwrap_or_default() as usize,
    };
    let options = HtmlOptions {
        string_limit,
        uncompressed,
        overwrite: false,
    };
    let out = std::env::temp_dir().join(format!("archlens-review-page-{}", std::process::id()));
    let _ = fs::remove_dir_all(&out);
    fs::create_dir_all(&out).map_err(|error| error.to_string())?;
    let refusal = write_review_html(&out, &data, &written, &assets, options);
    let _ = fs::remove_dir_all(&out);
    let today = args[0].as_str().unwrap_or_default();
    refusal
        .map(|refusal| json!(refusal.map(|text| text.replace(&*out.to_string_lossy(), today))))
        .map_err(|error| error.to_string())
}

/// `CaptureContext` of `src/connectors/model.ts`, every field of it.
fn capture_context(value: &Value) -> Result<CaptureContext, String> {
    let fields = crate::context_projection::CaptureContextProjection::project(value);
    let text = |field: Option<&Value>| field.and_then(Value::as_str).map(str::to_string);
    Ok(CaptureContext {
        head_revision: text(fields.head_revision),
        revision_side: text(fields.revision_side),
        captured_files: read(fields.captured_files.unwrap_or(&Value::Null))?,
        captured_hashes: read(fields.captured_hashes.unwrap_or(&Value::Null))?,
        captured_line_counts: read(fields.captured_line_counts.unwrap_or(&Value::Null))?,
        captured_paths: read(fields.captured_paths.unwrap_or(&Value::Null))?,
        allow_revision_mismatch: fields
            .allow_revision_mismatch
            .is_some_and(|field| field.as_bool() == Some(true)),
        max_file_bytes: fields.max_file_bytes.and_then(Value::as_u64),
    })
}

/// `repo, baseRef, headRef, config, options` of `readHistory`, up to the refusals of the range.
fn history_plan(args: &Value) -> Result<(HistoryPlan, UserConfig), String> {
    let text = |i: usize| args[i].as_str().unwrap_or_default();
    let config = match &args[3] {
        Value::Null => UserConfig::default(),
        written => validate_config_value(written).map_err(|error| error.to_string())?,
    };
    let number = |key: &str, default: f64| args[4][key].as_f64().unwrap_or(default);
    let plan = plan_history(
        Path::new(text(0)),
        text(1),
        text(2),
        number("limit", 200.0),
        number("broadThreshold", 80.0),
    )?;
    Ok((plan, config))
}

fn history(args: &Value) -> Result<Value, String> {
    let (plan, config) = history_plan(args)?;
    let history = read_history(plan, &config, None, &mut |_, _, _| {})?;
    serde_json::to_value(history).map_err(|error| error.to_string())
}

fn history_connector(args: &Value) -> Result<Value, String> {
    let (plan, config) = history_plan(args)?;
    let context = args[5]
        .is_object()
        .then(|| capture_context(&args[5]))
        .transpose()?;
    let result =
        read_git_history_connector(plan, &config, None, &mut |_, _, _| {}, context.as_ref())?;
    serde_json::to_value(result).map_err(|error| error.to_string())
}

/// `None` when no Rust function takes this call. A hole in an array of values arrives as `null`.
fn answer(name: &str, args: &Value) -> Option<Result<Value, String>> {
    let first = &args[0];
    let text = first.as_str().unwrap_or_default();
    Some(match name {
        // A second argument names a folder to keep the files in, for a caller that compares them.
        "review/stored.writeReviewReport" => read::<ReviewViewsData>(first).and_then(|mut data| {
            let kept = args[1].as_str().map(PathBuf::from);
            let out = kept.clone().unwrap_or_else(|| {
                std::env::temp_dir().join(format!("archlens-review-calls-{}", std::process::id()))
            });
            let _ = fs::remove_dir_all(&out);
            let written = write_review_tree(&out, &mut data).map_err(|error| error.to_string());
            if kept.is_none() {
                let _ = fs::remove_dir_all(&out);
            }
            written.map(|w| json!({ "digest": w.digest, "jsonChars": w.json_chars }))
        }),
        "review/tree.partitionReview" => read(first).and_then(partitioned),
        "review/stored.writeReviewHtml" => review_html(args),
        "core/html-export.safeJson" => safe_json(first)
            .map(Value::from)
            .map_err(|error| error.to_string()),
        "core/html-export.renderReportHtml" => report_html(args),
        // One call of the matcher `globSet` returns, or, without a path, its refusal.
        "core/util.globSet" => read::<Vec<String>>(first).and_then(|patterns| {
            let set = GlobSet::new(&patterns)?;
            Ok(json!(set.matches(args[1].as_str().unwrap_or_default())))
        }),
        "connectors/git-history.readHistory" => history(args),
        "connectors/git-history.readGitHistoryConnector" => history_connector(args),
        "decision/evaluate.bindCall" => read::<FlowFunction>(first).and_then(|function| {
            // Overrides are a feature of the viewer only.
            if args[2].as_object().is_some_and(|o| !o.is_empty()) {
                return Err("overrides are not ported".to_string());
            }
            let call: CallBinding = read(&args[1])?;
            Ok(bind_call(&function, &call)
                .iter()
                .map(|v| v.as_ref().map_or(Value::Null, decision_json))
                .collect())
        }),
        "decision/evaluate.evaluate" => read::<DecisionExpression>(first).map(|expression| {
            let inputs: Vec<Option<DecisionValue>> = args[1]
                .as_array()
                .into_iter()
                .flatten()
                .map(|v| (!v.is_null()).then(|| decision_value(v)))
                .collect();
            decision_json(&evaluate(&expression, &inputs))
        }),
        "decision/evaluate.truth" => Ok(json!(truth(&decision_value(first)))),
        "review/change-view.routeNodeIds" => read::<ReviewViewsData>(first)
            .and_then(|data| route_node_ids(&data))
            .map(|ids| ids.into_iter().collect::<Vec<_>>().into()),
        "review/metadata.configurationPath" => Ok(json!(configuration_path(text))),
        "review/queries.preferredSite" => read::<EdgeDelta>(first).map(|edge| {
            let (side, index) = preferred_site(&edge);
            json!({ "side": side.as_str(), "index": index })
        }),
        "review/small-edit.foldedFiles" => read::<ReviewViewsData>(first).map(|data| {
            folded_files(&data)
                .into_iter()
                .map(|(kind, artifact)| json!({ "kind": kind.as_str(), "artifact": artifact }))
                .collect()
        }),
        "connectors/flows.parseAuthoredFlows" => {
            parse_authored_flows(text.as_bytes(), args[1].as_str())
                .and_then(|flows| serde_json::to_value(flows).map_err(|error| error.to_string()))
        }
        "connectors/host.readLocalFlowsFile" => Ok(match read_local_flows_file(text) {
            Ok(flows) => json!({ "ok": true, "flows": flows }),
            Err(refused) => json!({ "ok": false, "path": refused.path, "error": refused.error }),
        }),
        "connectors/host.readLocalLinksConnectors" => {
            read::<Vec<String>>(first).and_then(|paths| {
                let context = args[1]
                    .is_object()
                    .then(|| capture_context(&args[1]))
                    .transpose()?;
                read_local_links_connectors(&paths, context.as_ref())
                    .map(|local| json!({ "links": local.links, "results": local.results }))
            })
        }
        "connectors/git-history.parseNameStatus" => parse_name_status(text).map(|files| {
            // Today's answer has no line counts yet.
            files
                .into_iter()
                .map(|file| {
                    let mut out = json!(file);
                    if let Some(out) = out.as_object_mut() {
                        out.shift_remove("added");
                        out.shift_remove("removed");
                    }
                    out
                })
                .collect()
        }),
        "connectors/git-history.parseNumstat" => parse_numstat(text).map(|counts| {
            counts
                .into_iter()
                .map(|(path, line)| {
                    (
                        path,
                        json!({ "added": line.added, "removed": line.removed }),
                    )
                })
                .collect::<serde_json::Map<_, _>>()
                .into()
        }),
        "diagram/mermaid.readMermaid" => Ok(json!(read_mermaid(text))),
        "diagram/resolve.resolveDiagrams" => resolved(args),
        _ => return None,
    })
}

fn resolved(args: &Value) -> Result<Value, String> {
    let analysis: Analysis = read(&args[0])?;
    let snapshot: Snapshot = read(&args[1])?;
    let execution: Option<ExecutionSnapshot> = read(&args[2])?;
    let config: DiagramConfig = read(&args[3])?;
    let local: Option<Vec<LinksSource>> = read(&args[4])?;
    let data = resolve_diagrams(
        &analysis,
        &snapshot,
        execution.as_ref(),
        &config,
        &local.unwrap_or_default(),
    )?;
    serde_json::to_value(data).map_err(|error| error.to_string())
}

#[cfg(test)]
mod before_m13_tests;
