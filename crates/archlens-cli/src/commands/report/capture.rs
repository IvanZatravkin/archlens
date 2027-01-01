use std::path::Path;

use archlens_analysis::review_bundle::{ReviewBundleInputs, assemble_review_bundle};
use archlens_core::review_bundle::MeasuredInputs;
use archlens_core::{ReviewViewsData, config::UserConfig, config::check_wgsl_patterns};
use archlens_store::git::{capture_git_revisions, merge_base, resolve_revision};
use archlens_store::review_store::read_review_report;
use serde::de::DeserializeOwned;
use serde_json::Value;

use super::cache::{Persist, ReportCache};
use crate::args::ParsedArgs;
use crate::inputs::{
    LoadBundleInputsOptions, RawInputs, capture_context, check_external_inputs,
    load_cli_bundle_inputs, saved_inputs,
};
use crate::print_error_line;
use crate::query::{ReportDemand, git_history};
use crate::timings::PhaseReporter;

pub(super) fn absolute(path: &str) -> Result<String, String> {
    let cwd = std::env::current_dir().map_err(|error| error.to_string())?;
    Ok(archlens_core::js::path_resolve(
        &cwd.to_string_lossy(),
        &[path],
    ))
}

pub(super) fn section<T: DeserializeOwned>(value: Option<&Value>) -> Result<Option<T>, String> {
    value
        .filter(|value| !value.is_null())
        .map(|value| T::deserialize(value).map_err(|error| error.to_string()))
        .transpose()
}

pub(super) struct Identity {
    /// Absent when nothing is cached.
    key: Option<String>,
    repo: String,
    base_revision: String,
    head_revision: String,
    title: String,
}

impl Identity {
    pub(super) fn key(&self) -> Option<&str> {
        self.key.as_deref()
    }
}

pub(super) fn resolve_identity(
    args: &ParsedArgs,
    config: &UserConfig,
    cache: &ReportCache,
) -> Result<Option<Identity>, String> {
    let Some(repo) = args.value("repo") else {
        return Ok(None);
    };
    let path = Path::new(repo);
    let base_ref = args.non_empty("base");
    if args.flag("merge-base") && base_ref.is_none() {
        return Err("--merge-base requires --base.".to_string());
    }
    let head_revision = resolve_revision(path, args.value("head").unwrap_or("HEAD"))
        .map_err(|error| error.to_string())?;
    let base_revision = match base_ref {
        Some(base) if args.flag("merge-base") => merge_base(path, base, &head_revision),
        Some(base) => resolve_revision(path, base),
        None => Ok(head_revision.clone()),
    }
    .map_err(|error| error.to_string())?;
    let title = absolute(repo)?
        .rsplit('/')
        .next()
        .unwrap_or_default()
        .to_string();
    let inputs_path = args.value("inputs");
    let inputs_base_path = args.value("inputs-base");
    check_external_inputs(
        args.flag("allow-external-inputs"),
        inputs_path,
        inputs_base_path,
    )?;
    let key = cache.bundle_key(&base_revision, &head_revision, &title, args, config)?;
    Ok(Some(Identity {
        key,
        repo: repo.to_string(),
        base_revision,
        head_revision,
        title,
    }))
}

pub(super) fn acquire_bundle(
    args: &ParsedArgs,
    config: &UserConfig,
    identity: Option<&Identity>,
    facts: bool,
    demand: &ReportDemand,
    cache: &mut ReportCache,
    phases: &mut PhaseReporter,
) -> Result<(ReviewViewsData, Persist, RawInputs), String> {
    if let Some(review) = args.value("review") {
        let mut data = saved_review(args, config, review)?;
        let mut raw = saved_inputs(&data, args, false)?.attach(&mut data)?;
        raw.changed = demand.changes(&data, None)?;
        return Ok((data, Persist::Nothing, raw));
    }
    let Some(identity) = identity else {
        return Err("Choose --review or --repo.".to_string());
    };
    if let Some(key) = identity.key()
        && let Some(data) = cache.read_bundle(key, phases)
    {
        let mut raw = if demand.head.measurements() || demand.base.measurements() {
            saved_inputs(&data, args, false)?.into_raw()
        } else {
            RawInputs::default()
        };
        if demand.head.changes() {
            raw.changed = demand.cached_changes(Path::new(&identity.repo), &data)?;
        }
        return Ok((data, Persist::Touch(key.to_string()), raw));
    }

    let allow = args.flag("allow-revision-mismatch");
    let repo = Path::new(&identity.repo);
    let two_sided = args.non_empty("base").is_some();
    let pair = phases
        .measure("Capture", || {
            capture_git_revisions(
                repo,
                two_sided.then_some(identity.base_revision.as_str()),
                Some(&identity.head_revision),
                false,
                config,
            )
        })
        .map_err(|error| error.to_string())?;
    let head = &pair.head;
    // One snapshot passed twice is what marks a single revision.
    let base = if two_sided { &pair.base } else { head };
    let selected = |entries: &[archlens_types::CapturedEntry]| {
        entries
            .iter()
            .filter(|entry| entry.availability != "excluded")
            .count()
    };
    print_error_line(&format!(
        "Inventoried {} → {} paths ({} → {} selected). Analyzing inert source.",
        base.entries.len(),
        head.entries.len(),
        selected(&base.entries),
        selected(&head.entries),
    ));
    let inputs = load_cli_bundle_inputs(LoadBundleInputsOptions {
        inputs_path: args.value("inputs"),
        inputs_base_path: args.value("inputs-base"),
        head_context: &capture_context(head, None, allow, args.non_empty("inputs").is_some()),
        base_context: Some(&capture_context(
            base,
            Some("base"),
            allow,
            args.non_empty("inputs-base").is_some(),
        )),
        allow_revision_mismatch: allow,
        allow_external_inputs: args.flag("allow-external-inputs"),
        require_inputs_for_base: false,
        repo_path: Some(repo),
        base_revision: base.revision.as_deref(),
        head_revision: head.revision.as_deref(),
    })?;
    let mut data = assemble_review_bundle(
        base,
        head,
        ReviewBundleInputs {
            config: config.clone(),
            renames: pair.renames.clone(),
            title: identity.title.clone(),
            // Attached below, after the runtime join, as TypeScript orders them.
            measured: MeasuredInputs::default(),
            history: None,
            on_phase: &mut |phase, start| phases.mark(phase, start),
            analysis_in_workers: facts,
        },
    )
    .map_err(|error| error.to_string())?;
    let mut raw = inputs.attach(&mut data)?;
    raw.changed = demand.changes(&data, Some((repo, base, head)))?;
    let persist = identity.key.clone().map_or(Persist::Nothing, Persist::Save);
    Ok((data, persist, raw))
}

fn saved_review(
    args: &ParsedArgs,
    config: &UserConfig,
    review: &str,
) -> Result<ReviewViewsData, String> {
    let mut data = read_review_report(Path::new(review))
        .map_err(|error| error.to_string())?
        .data;
    if args.value("config").is_some() {
        if let Some(frame) = section(config.frame.as_ref())? {
            data.frame_config = Some(frame);
        }
        if let Some(wgsl) = section(config.wgsl.as_ref())? {
            data.wgsl_config = Some(wgsl);
        }
    }
    if let Some(wgsl) = &data.wgsl_config {
        check_wgsl_patterns(wgsl)?;
    }
    Ok(data)
}

pub(super) fn attach_git_history(
    data: &mut ReviewViewsData,
    identity: Option<&Identity>,
    limit: f64,
) -> Result<String, String> {
    let Some(identity) = identity else {
        return Err("A Git history query requires a live --repo capture.".to_string());
    };
    let (history, prefix) = git_history(
        Path::new(&identity.repo),
        &identity.base_revision,
        &identity.head_revision,
        limit,
    )?;
    data.history = Some(history);
    Ok(prefix)
}
