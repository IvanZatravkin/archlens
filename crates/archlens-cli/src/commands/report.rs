//! Port of `src/cli/report.ts`.

use super::StackPolicy;

use std::path::Path;

use archlens_core::config::UserConfig;
use archlens_store::cache::{assert_cache_outside_roots, collect_analysed_target_roots};
use archlens_types::languages::SyntacticLanguage;

use crate::args::{OptionKind, ParsedArgs, parse_args_with_positionals};
use crate::inputs::read_config_file;
use crate::print_line;
use crate::query::history_limit;
use crate::timings::PhaseReporter;

mod art;
#[cfg(test)]
mod art_tests;
mod cache;
#[cfg(test)]
mod cache_tests;
mod capture;
mod check;
mod facts;
#[cfg(test)]
mod tests;

pub use check::{ExecuteReportOptions, ReportRun, execute_report_check_and_render};

pub(super) const STACK_POLICY: StackPolicy = StackPolicy::Large;

const OPTIONS: &[(&str, OptionKind)] = &[
    ("report", OptionKind::String),
    ("review", OptionKind::String),
    ("repo", OptionKind::String),
    ("base", OptionKind::String),
    ("head", OptionKind::String),
    ("query", OptionKind::String),
    ("history-limit", OptionKind::String),
    ("merge-base", OptionKind::Boolean),
    ("config", OptionKind::String),
    ("project", OptionKind::String),
    ("inputs", OptionKind::String),
    ("inputs-base", OptionKind::String),
    ("allow-revision-mismatch", OptionKind::Boolean),
    ("allow-external-inputs", OptionKind::Boolean),
    ("render", OptionKind::Boolean),
    ("art", OptionKind::String),
    ("preview-faults", OptionKind::Boolean),
    ("strict", OptionKind::Boolean),
    ("cache", OptionKind::String),
    ("no-cache", OptionKind::Boolean),
    ("timings", OptionKind::Boolean),
    ("out", OptionKind::String),
    ("help", OptionKind::Boolean),
];

pub(super) fn help() -> String {
    let languages: Vec<&str> = SyntacticLanguage::ALL
        .iter()
        .map(|language| language.label())
        .collect();
    format!(
        "archlens-report — check and render a change report bound to two captured revisions

  archlens-report facts  --repo /path --base SHA --head SHA --config trusted-config.json
  archlens-report check  --report change.report.yaml --review reviews/pr --render --out dir
  archlens-report render --report change.report.yaml --repo /path --head SHA --config trusted-config.json --out dir

A single-revision report (revision: SHA in the YAML) needs one revision: omit --base, or give the head again.

facts   prints the binding header, contexts, messages m1…mN, context membership changes, changed files and gaps
        --query @file also prints query result rows and gaps
check   prints one PASS/FAIL/WARN line per rule and element; exits 1 when anything fails
render  refuses a failing report; writes report.html, diffs.html (changed files only) and report.txt

--report file.report.yaml   The authored report (format archlens-report/1); check and render only
--review dir                A saved archlens-review report directory, instead of capturing
--repo, --base, --head      Capture revisions from Git objects, as archlens-review does; without --base, one revision
--query @file               With facts, run a bounded query JSON file and print its rows and gaps
--history-limit count       Maximum first-parent commits to read for a history query (default 200)
--merge-base                Compare against the merge base of --base and --head
--config trusted-config.json  Data-only JSON or YAML config (limits, execution entries, callback contracts, frame.callShapes, wgsl.compose)
--project tsconfig.json       Repository-relative compiler configuration
--inputs manifest.json      Optional head archlens-inputs.json or runtime.json manifest
--inputs-base manifest.json Optional base-revision runtime manifest for runtime delta comparison
--allow-revision-mismatch   Proceed when an input manifest revision differs from capture head/base
--allow-external-inputs     Allow an input manifest to reference files outside its own folder
--render                    With check, render report.html, diffs.html and report.txt after a single check pass
--art directory             Trusted local PNGs outside the analysed roots, for render or check --render
                            Crops embed the whole PNG. Remove private pixels first. Check labels at 255 px.
--preview-faults            Attach failing fault models for diagnostic rendering while still exiting 1
--strict                    Fails (exit 1) on contradicted, not-checked, or authored arrows, including declared-channel
                             arrows; lists unproven arrows under UNKNOWN. Compiler-verified, message, WGSL, and
                             listed per-language syntactic call arrows ({}) pass; generic name-only matches remain
                             not checked. Always prints the per-language syntactic count(s) alongside the verified count.
--cache dir                 Override disk cache directory (default: $ARCHLENS_CACHE_DIR, $XDG_CACHE_HOME/arch-lens, ~/.cache/arch-lens)
--no-cache                  Disable disk store, facts, and bundle caching
--timings                   Print phase timings and peak RSS
--out directory             Output directory for render (default archlens-report)
--help                      Print this help
",
        languages.join(", ")
    )
}

fn read_config(args: &ParsedArgs) -> Result<UserConfig, String> {
    let mut config = read_config_file(args.value("config"))?;
    if let Some(project) = args.value("project") {
        config
            .set_project(project)
            .map_err(|error| error.to_string())?;
    }
    Ok(config)
}

fn run_cli(args: &[String]) -> Result<u8, String> {
    let (args, positionals) = parse_args_with_positionals(args, OPTIONS)?;
    let command = positionals.first().map(String::as_str).unwrap_or_default();
    if args.flag("help") || command.is_empty() {
        print_line(&help());
        return Ok(0);
    }
    if !matches!(command, "facts" | "check" | "render") {
        return Err(format!(
            "Unknown command \"{command}\"; use facts, check or render."
        ));
    }
    if args.flag("query") && command != "facts" {
        return Err("--query is only valid with report facts.".to_string());
    }
    if args.flag("query") && args.non_empty("query").is_none() {
        return Err("--query must be a query JSON value or @file path.".to_string());
    }
    let _ = history_limit(&args)?;
    if command != "facts" && args.non_empty("report").is_none() {
        return Err("--report is required.".to_string());
    }
    if args.non_empty("review").is_some() == args.non_empty("repo").is_some() {
        return Err("Choose --review or --repo.".to_string());
    }
    let should_render = command == "render" || args.flag("render");
    if args.flag("art") && (!should_render || command == "facts") {
        return Err("--art is only valid with report render or report check --render.".to_string());
    }
    if args.flag("art") && args.non_empty("art").is_none() {
        return Err("--art requires a non-empty directory path.".to_string());
    }

    let config = read_config(&args)?;
    let out = args.value("out").unwrap_or("archlens-report");
    if should_render && let Some(repo) = args.value("repo") {
        let roots =
            collect_analysed_target_roots(&[Path::new(repo)]).map_err(|error| error.to_string())?;
        assert_cache_outside_roots(Path::new(out), &roots).map_err(|error| error.to_string())?;
    }
    let mut phases = PhaseReporter::new(args.flag("timings"));
    let mut cache = cache::ReportCache::open(&args)?;
    let outcome = if command == "facts" {
        facts::run(&args, &config, &mut cache, &mut phases)
    } else {
        check::run(command, &args, &config, &mut cache, &mut phases)
    };
    cache.finish();
    phases.print_timings();
    outcome
}

// @topic report-claim-checking
/// `archlens-report` with its arguments. A report that fails has printed why, so it ends with
/// the empty message.
pub fn run(args: &[String]) -> Result<(), String> {
    match archlens_store::manifest::with_manifest_reads(|| run_cli(args))? {
        0 => Ok(()),
        _ => Err(String::new()),
    }
}
