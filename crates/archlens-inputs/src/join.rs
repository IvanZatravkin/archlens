//! Mirrors `src/runtime/join.ts`.

use indexmap::IndexMap;

use crate::validate::validate_connector_result;
use archlens_core::connectors::checks::{
    CaptureContext, assert_registered_connectors_accepted, revisions_agree,
};
use archlens_core::connectors::model::ConnectorResult;
use archlens_core::connectors::runtime::{RuntimeInputFacts, resolve_source_map_location};
use archlens_core::model::ReviewViewsData;
use archlens_core::runtime::model::{
    RuntimeAnalyzeInput, RuntimeBundleSpec, RuntimeDeltaFacts, RuntimeFacts, SourceMapLookupEntry,
};
use archlens_core::workspace::folders::FolderResolver;
use archlens_runtime::runtime::delta::{
    CompareRuntimeInput, RuntimeDeltaThresholdOverride, build_runtime_delta,
};
use archlens_runtime::runtime::facts::{
    analyze_runtime_profile, build_runtime_graph_context, match_script_url,
};
use archlens_runtime::runtime::profile::{coverage_of, cpu_profile_of};
use archlens_runtime::runtime::validate::validate_runtime_facts;

// @topic source-map-runtime
#[derive(Clone, Debug, Default)]
pub struct RuntimeJoinOptions {
    pub source_root: Option<String>,
    pub folder_depth: Option<u32>,
    /// `"head"` (the default) or `"base"`.
    pub side: Option<String>,
}

fn present(value: Option<&String>) -> Option<&str> {
    value.map(String::as_str).filter(|v| !v.is_empty())
}

// @topic external-input-connectors
/// Builds a `CaptureContext` for either `"head"` or `"base"` directly from a report.
pub fn build_report_capture_context(
    data: &ReviewViewsData,
    allow_revision_mismatch: bool,
    side: &str,
    max_file_bytes: Option<u64>,
) -> CaptureContext {
    let is_base = side == "base";
    let head_revision = if is_base {
        data.review.base.revision.clone()
    } else {
        let history = data.history.as_ref().and_then(|h| h.head.clone());
        data.review.head.revision.clone().or(history)
    };
    let captured_paths = data
        .artifacts
        .iter()
        .filter(|a| if is_base { &a.before } else { &a.after }.is_some())
        .map(|a| match (&a.previous_path, is_base) {
            (Some(previous), true) => previous.clone(),
            _ => a.path.clone(),
        })
        .collect();
    let mut captured_line_counts = IndexMap::new();
    for node in &data.review.nodes {
        let sided = if is_base { &node.before } else { &node.after };
        if let Some(sided) = sided
            && node.node.kind == "file"
            && sided.location.end_line > 0
        {
            captured_line_counts.insert(sided.file.clone(), u64::from(sided.location.end_line));
        }
    }
    let sources = if is_base {
        &data.review.sources.base
    } else {
        &data.review.sources.head
    };
    let captured_hashes: IndexMap<String, String> = data
        .review
        .files
        .iter()
        .filter_map(|f| if is_base { &f.before } else { &f.after }.as_ref())
        .filter(|info| !info.hash.is_empty())
        .map(|info| (info.path.clone(), info.hash.clone()))
        .collect();
    CaptureContext {
        head_revision: head_revision.filter(|r| !r.is_empty()),
        revision_side: is_base.then(|| "base".to_string()),
        captured_files: (!sources.is_empty()).then(|| sources.clone()),
        captured_hashes: (!captured_hashes.is_empty()).then_some(captured_hashes),
        captured_line_counts: Some(captured_line_counts),
        captured_paths: Some(captured_paths),
        allow_revision_mismatch,
        max_file_bytes,
    }
}

// @topic source-map-runtime
/// Connector results the host read from one input manifest under a given capture context.
pub struct LoadedRuntimeInputs {
    pub results: Vec<ConnectorResult>,
    pub runtime: Option<ConnectorResult<RuntimeInputFacts>>,
}

/// Reads a base manifest under a capture context; the host does the file reading.
pub type ReadBaseRuntime<'a> = dyn Fn(&CaptureContext) -> Result<LoadedRuntimeInputs, String> + 'a;

// @topic source-map-runtime
/// A base-side runtime manifest the host reads on request, once per capture context the join needs.
pub struct BaseRuntimeSource<'a> {
    pub manifest_path: String,
    /// Absolute directory of the manifest; its prefix is stripped from base frame paths.
    pub manifest_dir: String,
    pub read: &'a ReadBaseRuntime<'a>,
}

/// Reads the base manifest against the report's base side. A base profile that explicitly targets
/// the head revision (allowed mismatch) is re-read against the head side, keeping the original
/// base-revision mismatch check and status line.
fn load_base_runtime(
    source: &BaseRuntimeSource,
    report: &ReviewViewsData,
    allow_revision_mismatch: bool,
) -> Result<ConnectorResult<RuntimeInputFacts>, String> {
    let context = build_report_capture_context(report, allow_revision_mismatch, "base", None);
    let loaded = (source.read)(&context)?;
    assert_registered_connectors_accepted(&loaded.results)?;
    let Some(runtime) = loaded.runtime.filter(|r| r.facts.is_some()) else {
        return Err(format!(
            "Base manifest {} has no runtime input.",
            source.manifest_path
        ));
    };
    let revision = runtime
        .facts
        .as_ref()
        .and_then(|f| present(f.manifest.revision.as_ref()));
    if allow_revision_mismatch
        && runtime.checks.revision.status == "mismatch"
        && let Some(revision) = revision
        && let Some(head) = present(report.review.head.revision.as_ref())
        && revisions_agree(revision, head)
    {
        let context = build_report_capture_context(report, true, "head", None);
        if let Some(mut reread) = (source.read)(&context)?
            .runtime
            .filter(|r| r.facts.is_some())
        {
            reread.checks.revision = runtime.checks.revision.clone();
            if let Some(original) = runtime.status_lines.first().filter(|l| !l.is_empty())
                && let Some(first) = reread.status_lines.first_mut()
                && first.starts_with("Revision:")
            {
                first.clone_from(original);
            }
            return Ok(reread);
        }
    }
    Ok(runtime)
}

fn validated(
    result: &ConnectorResult<RuntimeFacts>,
) -> Result<ConnectorResult<RuntimeFacts>, String> {
    let value = serde_json::to_value(result).map_err(|e| e.to_string())?;
    validate_connector_result(&value, Some(&validate_runtime_facts))
}

// @topic source-map-runtime
/// Converts a `runtime` connector result into `RuntimeFacts` joined against the captured review
/// graph for either side.
pub fn runtime_facts_from_connector_result(
    rt_result: &ConnectorResult<RuntimeInputFacts>,
    report: &ReviewViewsData,
    options: &RuntimeJoinOptions,
    folders: &FolderResolver,
) -> Result<ConnectorResult<RuntimeFacts>, String> {
    let Some(rt_facts) = &rt_result.facts else {
        return validated(&ConnectorResult {
            schema_version: 1,
            connector_id: rt_result.connector_id.clone(),
            facts: None,
            checks: rt_result.checks.clone(),
            status_lines: rt_result.status_lines.clone(),
        });
    };

    let folder_depth = options.folder_depth.unwrap_or(2);
    let side = options.side.as_deref().unwrap_or("head");
    let folder_of = |file: &str| folders.folder_of(file, folder_depth);
    let subfolder_of = |file: &str| folders.folder_of(file, folder_depth + 1);
    let graph = build_runtime_graph_context(report, Some(&folder_of), side, Some(&subfolder_of));
    let source_root = options
        .source_root
        .clone()
        .or_else(|| rt_facts.manifest.source_root.clone());

    let bundles = rt_facts
        .bundles
        .iter()
        .map(|b| RuntimeBundleSpec {
            url: b.bundle_path.clone(),
            has_source_map: b.source_map.is_some(),
            text: b.bundle_text.clone(),
        })
        .collect();

    let source_map_lookup = |script_url: &str, line0: u32, column0: u32| {
        let bundle = match_script_url(script_url, &rt_facts.bundles)?;
        let map = bundle.source_map.as_ref()?;
        let location = resolve_source_map_location(map, i64::from(line0), i64::from(column0))?;
        Some(SourceMapLookupEntry {
            original_source: location.source,
            original_line: u32::try_from(location.line - 1).ok(),
            original_column: u32::try_from(location.column).ok(),
        })
    };

    let chrome_version = rt_facts
        .manifest
        .tool_versions
        .as_ref()
        .and_then(|versions| versions.get("chrome"))
        .cloned();
    let facts = analyze_runtime_profile(RuntimeAnalyzeInput {
        cpu_profile: cpu_profile_of(&rt_facts.cpu_profile),
        coverage: rt_facts.v8_coverage.as_deref().map(coverage_of),
        bundles,
        source_map_lookup: &source_map_lookup,
        graph,
        source_root,
        profile_revision: rt_facts.manifest.revision.clone(),
        command: rt_facts.manifest.command.clone(),
        chrome_version,
        folder_depth: Some(folder_depth),
        status_lines: rt_result.status_lines.clone(),
    })?;

    validated(&ConnectorResult {
        schema_version: 1,
        connector_id: rt_result.connector_id.clone(),
        status_lines: facts.status_lines.clone(),
        facts: Some(facts),
        checks: rt_result.checks.clone(),
    })
}

// @topic git-history-parsing
pub fn infer_ancestry_from_report(
    report: &ReviewViewsData,
    base_revision: Option<&str>,
    head_revision: Option<&str>,
) -> &'static str {
    let (Some(base), Some(head)) = (
        base_revision.filter(|r| !r.is_empty()),
        head_revision.filter(|r| !r.is_empty()),
    ) else {
        return "unchecked";
    };
    if revisions_agree(base, head) {
        return "ancestor";
    }
    if let Some(history) = report.history.as_ref().filter(|h| !h.events.is_empty()) {
        let agree = |recorded: &Option<String>, revision: &str| {
            recorded
                .as_deref()
                .is_some_and(|r| revisions_agree(r, revision))
        };
        if agree(&history.base, base) && agree(&history.head, head) {
            return "ancestor";
        }
        if agree(&history.base, head) && agree(&history.head, base) {
            return "not-ancestor";
        }
    }
    "unchecked"
}

// @topic source-map-runtime
pub struct BuildRuntimeDeltaOptions<'a> {
    pub report: &'a ReviewViewsData,
    pub head_runtime: &'a ConnectorResult<RuntimeInputFacts>,
    pub base_runtime: Option<&'a ConnectorResult<RuntimeInputFacts>>,
    /// Absolute manifest directories; their prefixes are stripped from frame paths.
    pub head_manifest_dir: Option<String>,
    pub base_manifest_dir: Option<String>,
    pub ancestry: Option<String>,
    pub threshold: Option<RuntimeDeltaThresholdOverride>,
    pub folder_depth: Option<u32>,
    pub source_root: Option<String>,
}

fn joined_facts(
    result: &ConnectorResult<RuntimeInputFacts>,
    opts: &BuildRuntimeDeltaOptions,
    side: &str,
    name: &str,
    folders: &FolderResolver,
) -> Result<RuntimeFacts, String> {
    let options = RuntimeJoinOptions {
        folder_depth: opts.folder_depth,
        source_root: opts.source_root.clone(),
        side: Some(side.to_string()),
    };
    let joined = runtime_facts_from_connector_result(result, opts.report, &options, folders)?;
    joined.facts.ok_or_else(|| {
        let status = joined.status_lines.join(" ");
        if status.is_empty() {
            format!("{name} runtime connector returned no facts.")
        } else {
            status
        }
    })
}

fn revision_of(result: &ConnectorResult<RuntimeInputFacts>) -> Option<&str> {
    result
        .facts
        .as_ref()
        .and_then(|f| f.manifest.revision.as_deref())
}

// @topic source-map-runtime
/// Builds validated `RuntimeDeltaFacts` from loaded head (and optional base) runtime results.
pub fn build_runtime_delta_from_connector_results(
    opts: BuildRuntimeDeltaOptions,
    folders: &FolderResolver,
) -> Result<RuntimeDeltaFacts, String> {
    let head = joined_facts(opts.head_runtime, &opts, "head", "Head", folders)?;

    let Some(base_runtime) = opts.base_runtime else {
        return build_runtime_delta(CompareRuntimeInput {
            head: &head,
            base: None,
            threshold: opts.threshold,
            ancestry: None,
            scenario: None,
            base_strip_paths: Vec::new(),
            head_strip_paths: Vec::new(),
            base_source_root: None,
            head_source_root: None,
        });
    };

    let base_revision = revision_of(base_runtime);
    let head_revision = revision_of(opts.head_runtime);
    let review = &opts.report.review;
    let base_matches_head_only = match (
        base_revision.filter(|r| !r.is_empty()),
        present(review.head.revision.as_ref()),
    ) {
        (Some(profile), Some(report_head)) => {
            revisions_agree(profile, report_head)
                && present(review.base.revision.as_ref())
                    .is_none_or(|report_base| !revisions_agree(profile, report_base))
        }
        _ => false,
    };
    let side = if base_matches_head_only {
        "head"
    } else {
        "base"
    };
    let base = joined_facts(base_runtime, &opts, side, "Base", folders)?;

    let ancestry = opts.ancestry.clone().unwrap_or_else(|| {
        infer_ancestry_from_report(opts.report, base_revision, head_revision).to_string()
    });
    let strip = |dir: &Option<String>| -> Vec<String> {
        dir.iter().filter(|d| !d.is_empty()).cloned().collect()
    };
    let source_root = |result: &ConnectorResult<RuntimeInputFacts>| {
        opts.source_root.clone().or_else(|| {
            result
                .facts
                .as_ref()
                .and_then(|f| f.manifest.source_root.clone())
        })
    };
    build_runtime_delta(CompareRuntimeInput {
        head: &head,
        base: Some(&base),
        ancestry: Some(ancestry),
        scenario: None,
        base_strip_paths: strip(&opts.base_manifest_dir),
        head_strip_paths: strip(&opts.head_manifest_dir),
        base_source_root: source_root(base_runtime),
        head_source_root: source_root(opts.head_runtime),
        threshold: opts.threshold.clone(),
    })
}

/// Host ancestry check for the base and head profile revisions (each `None` when its manifest
/// declares none).
pub type CheckAncestry<'a> = dyn Fn(Option<&str>, Option<&str>) -> Option<String> + 'a;

// @topic source-map-runtime
/// Head runtime input the host already read and accepted, plus optional base manifest and Git
/// ancestry.
pub struct RuntimeAttachInputs<'a> {
    pub head: ConnectorResult<RuntimeInputFacts>,
    pub head_manifest_dir: Option<String>,
    pub base: Option<BaseRuntimeSource<'a>>,
    pub allow_revision_mismatch: bool,
    /// Without it, ancestry is inferred from the report's history.
    pub check_ancestry: Option<&'a CheckAncestry<'a>>,
}

// @topic source-map-runtime
/// Joins runtime input against the report and sets `runtime` and `runtime_delta` on it.
pub fn attach_runtime(
    data: &mut ReviewViewsData,
    inputs: &RuntimeAttachInputs,
    folders: &FolderResolver,
) -> Result<(), String> {
    let Some(head_facts) = &inputs.head.facts else {
        return Ok(());
    };
    let options = RuntimeJoinOptions::default();
    let runtime = runtime_facts_from_connector_result(&inputs.head, data, &options, folders)?;
    if let Some(facts) = runtime.facts {
        data.runtime = Some(facts);
    }
    let base_runtime = inputs
        .base
        .as_ref()
        .map(|source| load_base_runtime(source, data, inputs.allow_revision_mismatch))
        .transpose()?;
    let ancestry = base_runtime
        .as_ref()
        .and_then(|base| base.facts.as_ref())
        .and_then(|base| {
            inputs.check_ancestry.and_then(|check| {
                check(
                    base.manifest.revision.as_deref(),
                    head_facts.manifest.revision.as_deref(),
                )
            })
        });
    let delta = build_runtime_delta_from_connector_results(
        BuildRuntimeDeltaOptions {
            report: data,
            head_runtime: &inputs.head,
            base_runtime: base_runtime.as_ref(),
            head_manifest_dir: inputs.head_manifest_dir.clone(),
            base_manifest_dir: inputs.base.as_ref().map(|b| b.manifest_dir.clone()),
            ancestry,
            threshold: None,
            folder_depth: None,
            source_root: None,
        },
        folders,
    )?;
    data.runtime_delta = Some(delta);
    Ok(())
}
