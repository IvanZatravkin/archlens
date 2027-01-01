use std::time::Instant;

use archlens_core::UserConfig;
use archlens_core::model::Analysis;
use archlens_core::projection::build_analysis;
use archlens_core::review_bundle::BundleError;
use archlens_engine::{resolve_snapshot_tsconfig, to_engine_snapshot};
use archlens_lang_ts::{collect_typescript_evidence_compact, to_ts_program_input};
use archlens_review::review_bundle::{AnalyzedSides, SideFacts};
use archlens_tsrs::{TsProgram, TsSession};
use archlens_types::ts_types::TypeScriptEvidence;
use archlens_types::{Config, EngineSnapshot, Snapshot};

use crate::decision::extract_decisions;
use crate::execution::{ExecutionOptions, extract_configured_execution};

/// `assertPath`: a captured or configured path must stay inside the repository.
fn assert_path(path: &str) -> Result<(), BundleError> {
    let drive = path.as_bytes();
    let unsafe_path = path.is_empty()
        || path.starts_with('/')
        || (drive.len() > 1 && drive[0].is_ascii_alphabetic() && drive[1] == b':')
        || path.split('/').any(|part| part == "..")
        || path.contains(['\0', '\\']);
    if unsafe_path {
        return Err(BundleError(format!(
            "Unsafe repository path: {}",
            archlens_core::js::json_stringify(&serde_json::Value::from(path))
        )));
    }
    Ok(())
}

/// Opens a captured side, projects its analysis, and reads what else is wanted in the same session.
fn in_program<T: Send>(
    snapshot: &Snapshot,
    config: &Config,
    read: impl FnOnce(&mut TsSession<'_>, &EngineSnapshot, &TypeScriptEvidence) -> T + Send,
) -> Result<(Analysis, T), BundleError> {
    for path in snapshot.files.keys() {
        assert_path(path)?;
    }
    if let Some(explicit) = config.tsconfig.as_ref().or(config.project.as_ref()) {
        assert_path(explicit)?;
    }
    let started = Instant::now();
    let engine = to_engine_snapshot(snapshot, config);
    let (tsconfig, captured) = resolve_snapshot_tsconfig(&engine, config);
    if let Some(project) = &config.project
        && !captured
    {
        return Err(BundleError(format!(
            "Project config not present in snapshot: {project}"
        )));
    }
    archlens_tsrs::with_ts_stack(|| {
        let program = TsProgram::open(&to_ts_program_input(
            &engine,
            tsconfig.filter(|_| captured),
            true,
        ))
        .map_err(|error| BundleError(error.to_string()))?;
        let diagnostics = program.all_diagnostics();
        let base_url = program.base_url_compatibility().map(str::to_owned);
        let limits = program.resolution_limits();
        program.with_session(|session| {
            let evidence = collect_typescript_evidence_compact(
                session,
                &engine,
                diagnostics,
                base_url,
                limits,
            )
            .map_err(BundleError)?
            .evidence;
            let analysis = build_analysis(&evidence, snapshot, &engine, config, started);
            let more = read(session, &engine, &evidence);
            Ok((analysis, more))
        })
    })
}

pub(super) fn analyze_side(
    snapshot: &Snapshot,
    config: &Config,
    options: &ExecutionOptions,
    decisions: bool,
) -> Result<SideFacts, BundleError> {
    let (analysis, (execution, decisions)) =
        in_program(snapshot, config, |session, engine, evidence| {
            let execution = extract_configured_execution(session, engine, evidence, options);
            let decisions = decisions.then(|| extract_decisions(session, evidence));
            (execution, decisions)
        })?;
    Ok(SideFacts {
        analysis,
        execution,
        decisions,
    })
}

pub(super) fn analyze_both(
    base: Option<&Snapshot>,
    head: &Snapshot,
    config: &Config,
    options: &ExecutionOptions,
    decisions: bool,
) -> Result<AnalyzedSides, BundleError> {
    let base = base
        .map(|base| analyze_side(base, config, options, decisions))
        .transpose()?;
    let head = analyze_side(head, config, options, decisions)?;
    Ok(AnalyzedSides { base, head })
}

pub(super) fn execution_options(config: &Config) -> Result<ExecutionOptions, BundleError> {
    ExecutionOptions::from_config(config.execution.as_ref()).map_err(BundleError)
}

/// `analyzeReviewSide` of each side, base first.
pub fn analyze_sides(
    base: Option<&Snapshot>,
    head: &Snapshot,
    config: &UserConfig,
) -> Result<AnalyzedSides, BundleError> {
    analyze_both(base, head, config, &execution_options(config)?, true)
}

/// `analyze(snapshot, config)`, for a commit between the endpoints.
pub fn analyze_snapshot(snapshot: &Snapshot, config: &Config) -> Result<Analysis, BundleError> {
    Ok(in_program(snapshot, config, |_, _, _| ())?.0)
}
