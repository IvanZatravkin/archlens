use std::path::Path;
use std::time::{Duration, Instant};

use archlens_analysis::review_bundle::{analyze_sides, analyze_snapshot};
use archlens_core::Analysis;
use archlens_core::config::UserConfig;
use archlens_core::diagram::model::LinksSource;
use archlens_core::js::to_number;
use archlens_core::model::AuthoredFlowsDocument;
use archlens_core::workspace::model::HistoryData;
use archlens_review::review_bundle::AnalyzedSides;
use archlens_store::cache::{
    BundleKeyInput, CacheLayout, CacheRunStats, HistoryCacheStats, assert_cache_outside_roots,
    bundle_cache_key, collect_analysed_target_roots, read_history_analysis, write_history_analysis,
};
use archlens_store::git::{
    CapturedPair, capture_git_revisions, git_prefix, merge_base, read_review_directory,
    resolve_revision,
};
use archlens_store::git_history::{
    HistoryPlan, StructuralInputs, plan_history, read_git_history_connector,
};
use archlens_store::local_inputs::{read_local_flows_file, read_local_links_connectors};
use archlens_types::Snapshot;

use crate::args::ParsedArgs;
use crate::inputs::{
    LoadBundleInputsOptions, LoadedCliBundleInputs, capture_context, check_external_inputs,
    load_cli_bundle_inputs,
};
use crate::print_error_line;

/// `--out` and `--cache` must not lie inside what is analysed.
pub(super) fn check_outside_analysed(args: &ParsedArgs, out: &str) -> Result<(), String> {
    let targets: Vec<&Path> = ["repo", "base-dir", "head-dir"]
        .iter()
        .filter_map(|name| args.non_empty(name))
        .map(Path::new)
        .collect();
    let roots = collect_analysed_target_roots(&targets).map_err(|error| error.to_string())?;
    if roots.is_empty() {
        return Ok(());
    }
    for directory in std::iter::once(out).chain(args.value("cache")) {
        assert_cache_outside_roots(Path::new(directory), &roots)
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

/// The key of the cached review of a `--repo` run, from the revisions its refs name now.
pub(super) fn bundle_key(
    args: &ParsedArgs,
    config: &UserConfig,
    layout: &CacheLayout,
    repo: &str,
    title: &str,
) -> Result<Option<String>, String> {
    let path = Path::new(repo);
    let repo_prefix = git_prefix(path).map_err(|error| error.to_string())?;
    let base_supplied = args.non_empty("base").is_some();
    let head_revision = resolve_revision(path, args.value("head").unwrap_or("HEAD"))
        .map_err(|error| error.to_string())?;
    let base_revision = match args.non_empty("base") {
        Some(base) if args.flag("merge-base") => merge_base(path, base, &head_revision),
        Some(base) => resolve_revision(path, base),
        None => Ok(head_revision.clone()),
    }
    .map_err(|error| error.to_string())?;
    let inputs_path = args.value("inputs");
    let inputs_base_path = args.value("inputs-base");
    check_external_inputs(
        args.flag("allow-external-inputs"),
        inputs_path,
        inputs_base_path,
    )?;
    let input = BundleKeyInput {
        base_revision: &base_revision,
        head_revision: &head_revision,
        repo_prefix: &repo_prefix,
        base_supplied,
        config: config.written(),
        allow_revision_mismatch: args.flag("allow-revision-mismatch"),
        repo_title: title,
        inputs_path: inputs_path.map(Path::new),
        inputs_base_path: inputs_base_path.map(Path::new),
    };
    bundle_cache_key(layout, &input).map_err(|error| error.to_string())
}

/// Both sides as captured. No base means one revision, which is then held once.
pub(super) fn capture(args: &ParsedArgs, config: &UserConfig) -> Result<CapturedSides, String> {
    if let Some(repo) = args.non_empty("repo") {
        // The refs go on as typed: a snapshot's label is its ref.
        let base_ref = args.non_empty("base");
        let CapturedPair {
            base,
            head,
            renames,
        } = capture_git_revisions(
            Path::new(repo),
            base_ref,
            args.value("head"),
            args.flag("merge-base"),
            config,
        )
        .map_err(|error| error.to_string())?;
        return Ok((base_ref.map(|_| base), head, renames));
    }
    let (Some(base), Some(head)) = (args.non_empty("base-dir"), args.non_empty("head-dir")) else {
        return Err("Both directory sides are required.".to_string());
    };
    let read = |dir: &str, label| {
        read_review_directory(Path::new(dir), label, config).map_err(|error| error.to_string())
    };
    Ok((
        Some(read(base, "Before")?),
        read(head, "After")?,
        Default::default(),
    ))
}

pub(super) type CapturedSides = (
    Option<Snapshot>,
    Snapshot,
    std::collections::BTreeMap<String, String>,
);

pub(super) fn read_side_inputs(
    args: &ParsedArgs,
    repo: Option<&Path>,
    before: &Snapshot,
    head: &Snapshot,
    allow: bool,
) -> Result<
    (
        Option<AuthoredFlowsDocument>,
        Vec<LinksSource>,
        LoadedCliBundleInputs,
    ),
    String,
> {
    // The contexts may hold a copy of every captured text, so they end with the inputs they check.
    let with_texts = !args.values("links").is_empty()
        || args.non_empty("inputs").is_some()
        || args.non_empty("inputs-base").is_some();
    let head_context = capture_context(head, None, allow, with_texts);
    let base_context = capture_context(before, Some("base"), allow, with_texts);
    let flows = args
        .non_empty("flows")
        .map(read_local_flows_file)
        .transpose()
        .map_err(|refused| format!("Invalid flows file {}: {}", refused.path, refused.error))?;
    let mut links = read_local_links_connectors(args.values("links"), Some(&head_context))?.links;
    let mut inputs = load_cli_bundle_inputs(LoadBundleInputsOptions {
        inputs_path: args.value("inputs"),
        inputs_base_path: args.value("inputs-base"),
        head_context: &head_context,
        base_context: Some(&base_context),
        allow_revision_mismatch: allow,
        allow_external_inputs: args.flag("allow-external-inputs"),
        require_inputs_for_base: true,
        repo_path: repo,
        base_revision: before.revision.as_deref(),
        head_revision: head.revision.as_deref(),
    })?;
    links.append(&mut inputs.links);
    Ok((flows, links, inputs))
}

type HistoryRead = (Option<HistoryData>, Option<AnalyzedSides>, Option<Duration>);

pub(super) fn read_history(
    args: &ParsedArgs,
    before: &Snapshot,
    head: &Snapshot,
    base: Option<&Snapshot>,
    config: &UserConfig,
    layout: Option<&CacheLayout>,
    stats: &mut CacheRunStats,
) -> Result<HistoryRead, String> {
    let repo = args.non_empty("repo").map(Path::new);
    let allow = args.flag("allow-revision-mismatch");
    let mut history = None;
    let mut sides = None;
    let mut analysis_time = None;
    let structural = args.flag("structural-history");
    if args.flag("history") || structural {
        let (Some(repo), Some(_)) = (repo, args.non_empty("base")) else {
            return Err("History requires --repo and --base. Directory snapshots have no verified chronology.".to_string());
        };
        // The history checks only the head revision.
        let context = capture_context(head, None, allow, false);
        let number = |name, default| args.value(name).map_or(default, to_number);
        let plan = plan_history(
            repo,
            before.revision.as_deref().unwrap_or_default(),
            head.revision.as_deref().unwrap_or_default(),
            number("history-limit", 200.0),
            number("broad-threshold", 80.0),
        )?;
        let mut cache = HistoryCache {
            layout,
            config,
            stats: HistoryCacheStats::default(),
            run: stats,
        };
        let facts = if structural {
            let started = Instant::now();
            let analyzed = analyze_sides(base, head, config).map_err(|error| error.0)?;
            analysis_time = Some(started.elapsed());
            let facts = structural_history(plan, (before, head), &analyzed, &mut cache, &context)?;
            sides = Some(analyzed);
            facts
        } else {
            read_git_history_connector(plan, config, None, &mut progress, Some(&context))?.facts
        };
        if args.value("cache").is_some() {
            let counts = serde_json::to_string(&cache.stats).map_err(|error| error.to_string())?;
            print_error_line(&format!("History analysis cache: {counts}"));
        }
        history = facts;
    }
    Ok((history, sides, analysis_time))
}

fn progress(done: usize, total: usize, id: &str) {
    print_error_line(&format!(
        "History {done}/{total}: {}",
        id.get(..10).unwrap_or(id)
    ));
}

/// Commit analyses kept between runs, when there is a cache.
struct HistoryCache<'a> {
    layout: Option<&'a CacheLayout>,
    config: &'a UserConfig,
    stats: HistoryCacheStats,
    run: &'a mut CacheRunStats,
}

impl HistoryCache<'_> {
    fn analyze(&mut self, snapshot: &Snapshot) -> Result<Analysis, String> {
        let cached = self.layout.and_then(|layout| {
            read_history_analysis(layout, snapshot, self.config, &mut self.stats, self.run)
        });
        if let Some(analysis) = cached {
            return Ok(analysis);
        }
        let analysis = analyze_snapshot(snapshot, self.config).map_err(|error| error.0)?;
        self.keep(snapshot, &analysis)?;
        Ok(analysis)
    }

    /// An endpoint is analysed anyway, but a later run whose range has moved on needs its entry.
    fn keep_endpoint(&mut self, snapshot: &Snapshot, analysis: &Analysis) -> Result<(), String> {
        let Some(layout) = self.layout else {
            return Ok(());
        };
        let found = read_history_analysis(layout, snapshot, self.config, &mut self.stats, self.run);
        match found {
            Some(_) => Ok(()),
            None => self.keep(snapshot, analysis),
        }
    }

    fn keep(&mut self, snapshot: &Snapshot, analysis: &Analysis) -> Result<(), String> {
        let Some(layout) = self.layout else {
            return Ok(());
        };
        write_history_analysis(layout, snapshot, self.config, analysis, self.run)
            .map_err(|error| error.to_string())
    }
}

fn structural_history(
    plan: HistoryPlan,
    (base, head): (&Snapshot, &Snapshot),
    analyzed: &AnalyzedSides,
    cache: &mut HistoryCache<'_>,
    context: &archlens_core::connectors::checks::CaptureContext,
) -> Result<Option<HistoryData>, String> {
    let head_analysis = &analyzed.head.analysis;
    let base_analysis = analyzed
        .base
        .as_ref()
        .map_or(head_analysis, |side| &side.analysis);
    let endpoints = plan.has_commits();
    if endpoints {
        cache.keep_endpoint(base, base_analysis)?;
    }
    let config = cache.config;
    let mut analyze = |snapshot: &Snapshot| cache.analyze(snapshot);
    let facts = read_git_history_connector(
        plan,
        config,
        Some(StructuralInputs {
            base: (base, base_analysis),
            head: (head, head_analysis),
            analyze: &mut analyze,
        }),
        &mut progress,
        Some(context),
    )?
    .facts;
    if endpoints {
        cache.keep_endpoint(head, head_analysis)?;
    }
    Ok(facts)
}
