mod batch;

use super::StackPolicy;

use std::path::Path;

use archlens_core::FlowSide;
use archlens_engine::to_engine_snapshot;
use archlens_evidence::{self as evidence, Demand, Inputs};
use archlens_query::{EngineQuery, QueryResult};
use archlens_report::engine_anchor::{ReportCheckOptions, code_outputs};
use archlens_report::ts_scope::with_report_compiler;
use archlens_store::git::read_review_git;
use archlens_types::Config;
use serde_json::Value;

use crate::args::{OptionKind, parse_args};
use crate::inputs::{LoadBundleInputsOptions, capture_context, load_cli_bundle_inputs};
use crate::print_line;
use crate::query::{
    enabled_parsers, git_changes, git_history, history_limit, open_engine, read_query,
    same_resolved_git_revision,
};

pub(super) const STACK_POLICY: StackPolicy = StackPolicy::Large;

const HELP: &str = "archlens query — query captured code and measurements

  archlens query --repo . --base BASE --head HEAD --history @recent-churn.json
  archlens query --repo . --head HEAD --inputs inputs.json --query @coverage.json

--repo path             Repository or subfolder to capture
--head revision         Git revision to capture
--query @file           Query JSON or JSON text over code and optional measurements
--inputs path           Checked head input manifest, including Istanbul coverage
--base revision         Include first-parent history from this base
--history @file         Run a history query (requires --base)
--history-limit count   Maximum first-parent commits (default 200)
--batch -|@file         Evaluate a batch-1 request from stdin or a file
--help                  Print this help

Batch build {build}
";

pub(super) fn help() -> String {
    HELP.replace("{build}", env!("ARCHLENS_SOURCE_SHA256"))
}

fn query_snapshot(
    repo: &Path,
    base: Option<&str>,
    head: &str,
    query: &Value,
    history_limit: f64,
    inputs_path: Option<&str>,
) -> Result<QueryResult, String> {
    let config = Config::default();
    let head = read_review_git(repo, head, &config).map_err(|error| error.to_string())?;
    let snapshot = to_engine_snapshot(&head, &config);
    let demand = Demand::for_queries([query]);
    let history = base
        .filter(|_| demand.history_with_base())
        .map(|base| {
            git_history(
                repo,
                base,
                head.revision.as_deref().expect("Git revision"),
                history_limit,
            )
        })
        .transpose()?;
    let context = capture_context(&head, Some("head"), false, inputs_path.is_some());
    let loaded = load_cli_bundle_inputs(LoadBundleInputsOptions {
        inputs_path,
        inputs_base_path: None,
        head_context: &context,
        base_context: Some(&context),
        allow_revision_mismatch: false,
        allow_external_inputs: false,
        require_inputs_for_base: false,
        repo_path: Some(repo),
        base_revision: base,
        head_revision: head.revision.as_deref(),
    })?;
    let changed_base = history
        .as_ref()
        .and_then(|(data, _)| data.base.as_deref())
        .or(base)
        .filter(|_| demand.changes())
        .map(|base| read_review_git(repo, base, &config).map_err(|error| error.to_string()))
        .transpose()?;
    let changed = changed_base
        .filter(|base| {
            !same_resolved_git_revision(base.revision.as_deref(), head.revision.as_deref())
        })
        .map(|base| git_changes(repo, &base, &head))
        .transpose()?;
    let inputs = Inputs {
        history: history
            .as_ref()
            .map(|(data, prefix)| (data, prefix.as_str())),
        measured: Some(&loaded.measured),
        runtime: loaded.runtime.as_ref().map(|runtime| &runtime.head),
        changed: changed.as_deref(),
        extra: None,
    };
    let files_only = archlens_query::files_only(&evidence::families(), query)
        .map_err(|error| format!("{}: {}", error.code, error.message))?;
    let code = if files_only && inputs_path.is_none() && !demand.code() {
        Vec::new()
    } else {
        with_report_compiler(&snapshot, FlowSide::Head, None, None, |compiler| {
            let options = ReportCheckOptions {
                parsers: enabled_parsers(),
                values: crate::query::value_requests([query]),
                ..ReportCheckOptions::default()
            };
            code_outputs(None, &compiler, Some(&options))
        })
    };
    open_engine(&snapshot, code, &demand, inputs, |_, error| Err(error))?
        .query_all(query)
        .map_err(|error| format!("{}: {}", error.code, error.message))
}

// @topic query-engine-evaluation
pub fn run(args: &[String]) -> Result<(), String> {
    archlens_store::manifest::with_manifest_reads(|| run_cli(args))
}

fn run_cli(args: &[String]) -> Result<(), String> {
    if args
        .iter()
        .any(|arg| arg == "--batch" || arg.starts_with("--batch="))
    {
        return batch::run(args);
    }
    use OptionKind::{Boolean, String as Text};
    let args = parse_args(
        args,
        &[
            ("repo", Text),
            ("base", Text),
            ("head", Text),
            ("history", Text),
            ("query", Text),
            ("inputs", Text),
            ("history-limit", Text),
            ("help", Boolean),
        ],
    )?;
    if args.flag("help") {
        print_line(&help());
        return Ok(());
    }
    for key in ["repo", "base", "head", "query", "history", "inputs"] {
        if args.value(key).is_some_and(|s| s.trim().is_empty()) {
            return Err(format!("--{key} needs a value."));
        }
    }
    let repo = args.value("repo").ok_or("--repo is required.")?;
    let head = args.value("head").ok_or("--head is required.")?;
    let base = args.value("base");
    let recipe = match (args.value("history"), args.value("query")) {
        (Some(_), None) if base.is_none() => return Err("--base is required.".into()),
        (Some(recipe), None) | (None, Some(recipe)) => recipe,
        _ => return Err("Supply exactly one of --query or --history.".into()),
    };
    let result = query_snapshot(
        Path::new(repo),
        base,
        head,
        &read_query(recipe)?,
        history_limit(&args)?,
        args.value("inputs"),
    )?;
    let output = serde_json::to_string_pretty(&result).map_err(|error| error.to_string())?;
    print_line(&output);
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::fs;

    use tempfile::tempdir;

    use super::*;

    fn git(repo: &Path, args: &[&str]) -> String {
        let output = crate::commands::git_command(
            repo,
            &[
                "-c",
                "user.name=fixture",
                "-c",
                "user.email=fixture@example.invalid",
            ],
        )
        .args(args)
        .output()
        .unwrap();
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    fn commit(repo: &Path) -> String {
        git(repo, &["add", "-A"]);
        git(repo, &["commit", "-qm", "fixture"]);
        git(repo, &["rev-parse", "HEAD"])
    }

    #[test]
    fn subfolder_changes_distinguish_checkout_renames_from_local_names() {
        let temp = tempdir().unwrap();
        let repo = temp.path();
        let sub = repo.join("sub");
        git(repo, &["init", "-q"]);
        fs::create_dir(&sub).unwrap();
        fs::write(repo.join("old.ts"), "export const root = 1;\n").unwrap();
        fs::write(sub.join("old.ts"), "export const local = 2;\n").unwrap();
        fs::write(sub.join("a.ts"), "export const local = 1;\n").unwrap();
        fs::write(sub.join("b.ts"), "export function moved() { return 3; }\n").unwrap();
        let base = commit(repo);
        git(repo, &["mv", "old.ts", "a.ts"]);
        git(repo, &["mv", "sub/b.ts", "sub/c.ts"]);
        fs::write(sub.join("a.ts"), "export const local = 2;\n").unwrap();
        let config = Config::default();
        let base = read_review_git(&sub, &base, &config).unwrap();
        let head = read_review_git(&sub, &commit(repo), &config).unwrap();
        for relative in ["false", "true"] {
            git(repo, &["config", "diff.relative", relative]);
            let changes = git_changes(&sub, &base, &head).unwrap();
            assert_eq!(changes.len(), 1);
            assert_eq!(changes[0].path, "a.ts");
            assert_eq!(changes[0].added, [1]);
        }
    }

    #[test]
    fn subfolder_query_keeps_new_files_from_top_level_git_history_paths() {
        let temp = tempdir().unwrap();
        let repo = temp.path();
        git(repo, &["init", "-q", "-b", "main"]);
        git(repo, &["config", "diff.relative", "true"]);
        fs::create_dir_all(repo.join("sub/dir/src")).unwrap();
        fs::write(repo.join("sub/dir/src/kept.ts"), "export const n = 1;\n").unwrap();
        fs::write(repo.join("sub/dir/tsconfig.json"), "{}").unwrap();
        let base = commit(repo);
        fs::write(repo.join("sub/dir/src/kept.ts"), "export const n = 2;\n").unwrap();
        fs::write(repo.join("sub/dir/src/new.ts"), "export const added = 3;\n").unwrap();
        let head = commit(repo);
        let query = serde_json::from_str(include_str!(
            "../../../archlens-evidence/testdata/history-06/recent-churn.json"
        ))
        .unwrap();
        let result = query_snapshot(
            &repo.join("sub/dir"),
            Some(&base),
            &head,
            &query,
            200.0,
            None,
        )
        .unwrap();
        let files: Vec<&str> = result
            .items
            .iter()
            .map(|item| item.location.file.as_str())
            .collect();
        assert_eq!(files, ["src/new.ts"]);
        assert_eq!(result.items[0].id, "repository:file:src/new.ts");
        let churn: Vec<(String, f64)> = result
            .items
            .iter()
            .map(|item| {
                (
                    item.location.file.clone(),
                    item.attrs.as_ref().unwrap()["churn"].as_f64().unwrap(),
                )
            })
            .collect();
        assert_eq!(churn, [("src/new.ts".to_string(), 1.0)]);
    }
}
