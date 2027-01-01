//! `archlens-review`, as `src/cli/review.ts`.

use super::StackPolicy;

use std::path::Path;

use archlens_analysis::review_bundle::{FullReviewInputs, assemble_full_review};
use archlens_core::ReviewViewsData;
use archlens_core::config::UserConfig;
use archlens_core::js::{path_join, path_resolve};
use archlens_core::model::AuthoredFlowsDocument;
use archlens_core::review_bundle::MeasuredInputs;
use archlens_core::workspace::folders::FolderResolver;
use archlens_core::workspace::model::HistoryData;
use archlens_review::review_bundle::AnalyzedSides;
use archlens_store::cache::{
    CacheLayout, CacheRunStats, read_cached_review, resolve_cache_layout, write_cached_review,
};
use archlens_types::Snapshot;

use crate::analysis::producer;
use crate::args::{OptionKind, ParsedArgs, parse_args};
use crate::inputs::read_config_file;
use crate::timings::PhaseReporter;
use crate::{current_dir, print_error_line, print_line, viewer_assets};

mod review_inputs;
mod review_output;

use self::review_inputs::{
    bundle_key, capture, check_outside_analysed, read_history, read_side_inputs,
};
use self::review_output::{cache_line, write_output};

pub(super) const STACK_POLICY: StackPolicy = StackPolicy::Large;

const OPTIONS: &[(&str, OptionKind)] = &[
    ("repo", OptionKind::String),
    ("base", OptionKind::String),
    ("head", OptionKind::String),
    ("base-dir", OptionKind::String),
    ("head-dir", OptionKind::String),
    ("merge-base", OptionKind::Boolean),
    ("out", OptionKind::String),
    ("config", OptionKind::String),
    ("no-html", OptionKind::Boolean),
    ("timings", OptionKind::Boolean),
    ("project", OptionKind::String),
    ("title", OptionKind::String),
    ("history", OptionKind::Boolean),
    ("structural-history", OptionKind::Boolean),
    ("history-limit", OptionKind::String),
    ("broad-threshold", OptionKind::String),
    ("cache", OptionKind::String),
    ("links", OptionKind::String),
    ("flows", OptionKind::String),
    ("inputs", OptionKind::String),
    ("inputs-base", OptionKind::String),
    ("allow-revision-mismatch", OptionKind::Boolean),
    ("allow-external-inputs", OptionKind::Boolean),
    ("help", OptionKind::Boolean),
];

const HELP: &str = "ArchLens 0.8 — hierarchical system-change workspace

  node dist/cli/review.js --repo /path/to/project --base master --head HEAD --merge-base --out reviews/pr
  node dist/cli/review.js --repo /path/to/project --head HEAD --out reviews/snapshot
  node dist/cli/review.js --base-dir before --head-dir after --out reviews/captured

Writes the review as a folder tree under <out>/report/ (open it with archlens-serve --report <out>),
plus review.html when the review fits one browser string. All tracked paths remain in the inventory;
UTF-8 text (including Markdown and JSON) is captured within explicit size limits.
Binary / excluded / oversized / symlink / submodule entries are labeled, not hidden.
The compiler graph covers supported JS/TS; metadata is not invented runtime flow.
No target execution, checkouts, installs, transport, models or cloud assets.
Execution contexts need HTML module-script roots or explicit execution.entries.
Missing roots/callback contracts remain visible gaps, not invented Main placement.

--config trusted-config.json  Data-only JSON or YAML limits, execution entries and callback contracts
--project tsconfig.json       Repository-relative compiler configuration
--title text                  Report title
--history                     Index all first-parent commits between base and head
--structural-history          Also compare intermediate dependencies (implies --history)
--history-limit N             Refuse longer histories instead of silently sampling (default 200)
--broad-threshold N           Tag commits touching this many paths (default 80)
--cache directory             Cache complete history snapshot analyses by source/options hash
--links file.links.yaml       Check a local links file's diagram at head (repeatable); see docs/linked-diagrams.md
--flows file.flows.yaml       Attach reviewer-side before/after flows bound to base, head and fingerprint
--inputs manifest.json        Optional archlens-inputs.json or runtime.json manifest read as inert data
--inputs-base manifest.json   Optional base-revision runtime manifest for runtime delta comparison
--allow-revision-mismatch     Proceed when an input manifest revision differs from capture head/base
--allow-external-inputs       Allow an input manifest to reference files outside its own folder
--no-html                     Write the folder-tree report without review.html
--timings                     Print phase timings and peak RSS
--help                        Print this help
";

pub(super) fn help() -> String {
    HELP.to_string()
}

const NO_VIEWER: &str = "This build has no viewer; run pnpm run build before cargo build.";

// @topic review-tree-partitioning
/// `archlens-review` with its arguments. The error is the message the command stops with.
pub fn run(args: &[String]) -> Result<(), String> {
    archlens_store::manifest::with_manifest_reads(|| run_cli(args))
}

fn run_cli(args: &[String]) -> Result<(), String> {
    let args = parse_args(args, OPTIONS)?;
    if args.flag("help") {
        print_line(&help());
        return Ok(());
    }
    let repo = args.non_empty("repo");
    if repo.is_some()
        == (args.non_empty("base-dir").is_some() || args.non_empty("head-dir").is_some())
    {
        return Err("Choose --repo or --base-dir/--head-dir.".to_string());
    }
    let base_ref = args.non_empty("base");
    let merge = args.flag("merge-base");
    if repo.is_none() && (base_ref.is_some() || args.non_empty("head").is_some() || merge) {
        return Err("Git ref options require --repo.".to_string());
    }
    if merge && base_ref.is_none() {
        return Err("--merge-base requires --base.".to_string());
    }
    let mut config = read_config_file(args.non_empty("config"))?;
    let mut phases = PhaseReporter::new(args.flag("timings"));
    if let Some(project) = args.non_empty("project") {
        config.replace_project(project);
    }
    let cwd = current_dir()?;
    let out = path_resolve(&cwd, &[args.value("out").unwrap_or("archlens-review")]);
    check_outside_analysed(&args, &out)?;
    for name in ["report", "history.json", "review.html"] {
        if Path::new(&path_join(&[&out, name])).exists() {
            return Err(format!("Refusing to overwrite {name}"));
        }
    }
    let html = !args.flag("no-html");
    if html && viewer_assets().is_none() {
        return Err(NO_VIEWER.to_string());
    }

    let layout = match args.value("cache") {
        Some(dir) => {
            let repo = args.non_empty("repo").map(Path::new);
            let layout = resolve_cache_layout(producer(), Some(Path::new(dir)), false, repo, None)
                .map_err(|error| error.to_string())?;
            if let Some(warning) = &layout.warning {
                print_error_line(warning);
            }
            Some(layout).filter(|layout| layout.enabled)
        }
        None => None,
    };
    let title = match (args.value("title"), repo) {
        (Some(title), _) => title.to_string(),
        (None, Some(repo)) => path_resolve(&cwd, &[repo])
            .rsplit('/')
            .next()
            .unwrap_or_default()
            .to_string(),
        (None, None) => "Captured source comparison".to_string(),
    };

    let mut stats = CacheRunStats::default();
    let cacheable = !args.flag("history")
        && !args.flag("structural-history")
        && args.values("links").is_empty()
        && args.non_empty("flows").is_none();
    let key = match (&layout, repo) {
        (Some(layout), Some(repo)) if cacheable => {
            bundle_key(&args, &config, layout, repo, &title)?
        }
        _ => None,
    };
    let cached = match (&layout, &key) {
        (Some(layout), Some(key)) => phases.measure("Bundle cache read", || {
            read_cached_review(layout, key, Some(&mut stats))
        }),
        _ => None,
    };
    let mut data = match cached {
        Some(data) => data,
        None => {
            let mut data = assemble(
                &args,
                &config,
                layout.as_ref(),
                title,
                &mut stats,
                &mut phases,
            )?;
            if let (Some(layout), Some(key)) = (&layout, &key)
                && let Err(error) = write_cached_review(layout, key, &mut data, Some(&mut stats))
            {
                print_error_line(&format!("Warning: could not write bundle cache: {error}"));
            }
            data
        }
    };
    if let Some(layout) = &layout {
        match cache_line(layout, &mut stats) {
            Ok(line) => print_error_line(&line),
            Err(error) => print_error_line(&format!("Warning: cache cleanup failed: {error}")),
        }
    }
    write_output(&out, &mut data, html)?;
    phases.print_timings();
    Ok(())
}

/// Captures, reads every input and builds the review.
fn assemble(
    args: &ParsedArgs,
    config: &UserConfig,
    layout: Option<&CacheLayout>,
    title: String,
    stats: &mut CacheRunStats,
    phases: &mut PhaseReporter,
) -> Result<ReviewViewsData, String> {
    let (base, head, renames) = phases.measure("Capture", || capture(args, config))?;
    let before = base.as_ref().unwrap_or(&head);
    let selected = |snapshot: &Snapshot| {
        snapshot
            .entries
            .iter()
            .filter(|entry| entry.availability != "excluded")
            .count()
    };
    print_error_line(&format!(
        "Inventoried {} → {} paths ({} → {} selected). Analyzing inert source.",
        before.entries.len(),
        head.entries.len(),
        selected(before),
        selected(&head),
    ));
    let allow = args.flag("allow-revision-mismatch");
    let repo = args.non_empty("repo").map(Path::new);
    let (flows, links, inputs) = read_side_inputs(args, repo, before, &head, allow)?;
    let (history, sides, analysis_time) =
        read_history(args, before, &head, base.as_ref(), config, layout, stats)?;
    if let Some(elapsed) = analysis_time {
        phases.record("TS and execution analysis", elapsed);
    }
    full_review(FullReview {
        base,
        head,
        config,
        renames,
        title,
        links,
        flows,
        runtime: inputs.runtime,
        measured: inputs.measured,
        history,
        sides,
        phases,
    })
}

struct FullReview<'a> {
    base: Option<Snapshot>,
    head: Snapshot,
    config: &'a UserConfig,
    renames: std::collections::BTreeMap<String, String>,
    title: String,
    links: Vec<archlens_core::diagram::model::LinksSource>,
    flows: Option<AuthoredFlowsDocument>,
    runtime: Option<crate::inputs::CliRuntimeInputs>,
    measured: MeasuredInputs,
    history: Option<HistoryData>,
    sides: Option<AnalyzedSides>,
    phases: &'a mut PhaseReporter,
}

fn full_review(review: FullReview<'_>) -> Result<ReviewViewsData, String> {
    let FullReview {
        base,
        head,
        config,
        renames,
        title,
        links,
        flows,
        runtime,
        measured,
        history,
        sides,
        phases,
    } = review;
    let mut attach = runtime.map(|runtime| {
        move |data: &mut ReviewViewsData| {
            let folders = FolderResolver::new(&*data);
            runtime.attach(data, &folders)
        }
    });
    let mut on_phase = |phase: &str, start: bool| phases.mark(phase, start);
    assemble_full_review(
        base,
        head,
        FullReviewInputs {
            config,
            renames,
            title,
            links,
            flows,
            attach_runtime: attach.as_mut().map(|attach| attach as _),
            measured,
            history,
            sides,
            on_phase: &mut on_phase,
        },
    )
    .map_err(|error| error.0)
}
