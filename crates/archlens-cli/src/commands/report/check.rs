use super::{
    cache::{Persist, ReportCache},
    capture,
};

mod provider;

use std::io::{ErrorKind, Read};
use std::path::Path;

use archlens_core::{ReviewViewsData, config::UserConfig};
use archlens_report::engine_anchor::{
    EnabledParsers, ReportCheckOptions, report_query_anchor_sides, side_has_rust_sources,
    side_has_wgsl_sources, side_tree_sitter_languages,
};
use archlens_report::render_text::render_refusal;
use archlens_report::resolve::resolve_report;
use archlens_report_model::doc::{REPORT_MAX_INPUT_BYTES, Raw, ReportDocument, parse_report_file};
use archlens_report_model::model::{FlowSide, ReportResult};
use archlens_report_render::html::render_report_pages;
use archlens_report_render::text::{
    format_strict_arrow_summary, render_findings_text, render_report_text,
};

use crate::args::ParsedArgs;
use crate::query::{ReportDemand, history_limit};
use crate::timings::PhaseReporter;
use crate::{fs_message, print_error_line, print_line};

// @topic report-claim-checking
#[derive(Clone, Copy, Debug)]
pub struct ExecuteReportOptions<'a> {
    pub should_render: bool,
    pub print_findings: bool,
    pub out_dir: &'a Path,
}

// @topic report-claim-checking
#[derive(Clone, Debug)]
pub struct ReportRun {
    pub result: ReportResult,
    /// What TypeScript leaves in `process.exitCode`.
    pub exit_code: u8,
}

// @topic report-claim-checking
/// `resolveReport` once, then the pages and the text when rendering was asked for and there is a
/// model. The error is the message the command stops with.
pub fn execute_report_check_and_render(
    document: &ReportDocument,
    data: &ReviewViewsData,
    options: &ReportCheckOptions,
    execute: ExecuteReportOptions<'_>,
    phases: &mut PhaseReporter,
) -> Result<ReportRun, String> {
    execute_report_check_and_render_with_art(document, data, options, execute, phases, None, &[])
}

fn execute_report_check_and_render_with_art(
    document: &ReportDocument,
    data: &ReviewViewsData,
    options: &ReportCheckOptions,
    execute: ExecuteReportOptions<'_>,
    phases: &mut PhaseReporter,
    art_directory: Option<&Path>,
    analysed_roots: &[std::path::PathBuf],
) -> Result<ReportRun, String> {
    let mut result = phases
        .measure("Report check", || {
            resolve_report(document, data, Some(options))
        })
        .map_err(|error| error.0)?;
    if execute.print_findings || !result.ok || result.model.is_none() {
        print_line(&render_findings_text(&result.findings));
        if let Some(counts) = &result.strict_arrow_counts {
            print_line(&format_strict_arrow_summary(counts));
        }
    }
    let mut exit_code = u8::from(!result.ok);
    if execute.should_render {
        match &mut result.model {
            None => {
                print_error_line("The report fails its check; not rendering.");
                exit_code = 1;
            }
            Some(model) => {
                if let Some(refusal) = render_refusal(&document.root) {
                    return Err(refusal);
                }
                super::art::attach(model, art_directory, analysed_roots)?;
                let out = capture::absolute(&execute.out_dir.to_string_lossy())?;
                let text = render_report_text(model).map_err(|error| error.0)?;
                let pages = phases
                    .measure("Report render", || render_report_pages(model))
                    .map_err(|error| error.0)?;
                let files = [
                    ("report.html", &pages.page),
                    ("diffs.html", &pages.diffs),
                    ("report.txt", &text),
                ];
                for (name, _) in files {
                    let file = archlens_core::js::path_resolve(&out, &[name]);
                    crate::check_out_file(&out, &file, name)?;
                }
                create_output_folder(&out)?;
                for (name, content) in files {
                    let file = archlens_core::js::path_resolve(&out, &[name]);
                    std::fs::write(&file, content)
                        .map_err(|error| fs_message(&error, "open", &file))?;
                }
                print_error_line(&format!(
                    "Wrote {}, diffs.html and report.txt. Contains source; keep private.",
                    archlens_core::js::path_resolve(&out, &["report.html"])
                ));
            }
        }
    }
    Ok(ReportRun { result, exit_code })
}

fn create_output_folder(out: &str) -> Result<(), String> {
    std::fs::create_dir_all(out).map_err(|error| {
        if error.kind() == ErrorKind::AlreadyExists {
            format!("EEXIST: file already exists, mkdir '{out}'")
        } else {
            fs_message(&error, "mkdir", out)
        }
    })
}

pub(super) fn read_report(given: &str) -> Result<String, String> {
    let path = capture::absolute(given)?;
    let cap = REPORT_MAX_INPUT_BYTES as u64;
    let refused = |detail: String| format!("Cannot read {given}: {detail}");
    let too_large = |bytes: u64| refused(format!("{path} ({bytes} bytes) exceeds {cap} byte cap"));
    let meta =
        std::fs::metadata(&path).map_err(|error| refused(fs_message(&error, "stat", &path)))?;
    if !meta.is_file() {
        return Err(refused(format!("{path} is not a regular file")));
    }
    if meta.len() > cap {
        return Err(too_large(meta.len()));
    }
    let mut bytes = Vec::new();
    std::fs::File::open(&path)
        .map_err(|error| refused(fs_message(&error, "open", &path)))?
        .take(cap + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| refused(fs_message(&error, "read", &path)))?;
    if bytes.len() as u64 > cap {
        return Err(too_large(bytes.len() as u64));
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

pub(super) fn run(
    command: &str,
    args: &ParsedArgs,
    config: &UserConfig,
    cache: &mut ReportCache,
    phases: &mut PhaseReporter,
) -> Result<u8, String> {
    let report = args.value("report").unwrap_or_default();
    let document = parse_report_file(&read_report(report)?).map_err(|error| error.0)?;
    let demand = ReportDemand::for_document(&document);
    let uses_history = demand.history;
    if uses_history && args.non_empty("base").is_none() {
        return Err("A report Git history query requires --base.".to_string());
    }
    let identity = capture::resolve_identity(args, config, cache)?;
    if uses_history && identity.is_none() {
        return Err("A report Git history query requires a live --repo capture.".to_string());
    }
    let (mut data, persist, raw) = capture::acquire_bundle(
        args,
        config,
        identity.as_ref(),
        false,
        &demand,
        cache,
        phases,
    )?;
    let provider_bundle_key = match &persist {
        Persist::Touch(key) | Persist::Save(key) => Some(key.clone()),
        Persist::Nothing => None,
    };
    cache.persist_bundle(persist, &data);
    let history_path_prefix = if uses_history {
        Some(capture::attach_git_history(
            &mut data,
            identity.as_ref(),
            history_limit(args)?,
        )?)
    } else {
        None
    };
    let (ts_provider_cache, ts_provider_stats) = provider::create(
        cache,
        provider_bundle_key.as_deref(),
        config.project.as_deref(),
        demand.values.is_empty() && args.value("review").is_none(),
    );
    let mut options = check_options(
        args,
        config,
        &document,
        &data,
        demand,
        raw,
        history_path_prefix,
    )?;
    options.ts_provider_cache = ts_provider_cache;
    let out = args.value("out").unwrap_or("archlens-report");
    let art_directory = args.value("art").map(Path::new);
    let analysed_roots = if art_directory.is_some() {
        if let Some(repo) = args.value("repo") {
            archlens_store::cache::collect_analysed_target_roots(&[Path::new(repo)])
                .map_err(|error| error.to_string())?
        } else {
            Vec::new()
        }
    } else {
        Vec::new()
    };
    let run = execute_report_check_and_render_with_art(
        &document,
        &data,
        &options,
        ExecuteReportOptions {
            should_render: command == "render" || args.flag("render"),
            print_findings: command == "check",
            out_dir: Path::new(out),
        },
        phases,
        art_directory,
        &analysed_roots,
    );
    provider::merge_stats(cache, ts_provider_stats);
    let run = run?;
    Ok(run.exit_code)
}

fn check_options(
    args: &ParsedArgs,
    config: &UserConfig,
    document: &ReportDocument,
    data: &ReviewViewsData,
    demand: ReportDemand,
    raw: crate::inputs::RawInputs,
    history_path_prefix: Option<String>,
) -> Result<ReportCheckOptions, String> {
    let query = report_query_anchor_sides(document);
    let extra_type_script = archlens_report::engine_anchor::QuerySides {
        base: demand.base.code(),
        head: demand.head.code(),
    };
    let need_base = query.base || needs_side(document, FlowSide::Base)? || extra_type_script.base;
    let need_head = query.head || needs_side(document, FlowSide::Head)? || extra_type_script.head;
    let either = |has: fn(&ReviewViewsData, FlowSide) -> bool| {
        (need_base && has(data, FlowSide::Base)) || (need_head && has(data, FlowSide::Head))
    };
    let tree_sitter = [FlowSide::Base, FlowSide::Head]
        .into_iter()
        .flat_map(|side| side_tree_sitter_languages(data, side))
        .collect();
    Ok(ReportCheckOptions {
        values: demand.values.clone(),
        parsers: EnabledParsers {
            rust: either(side_has_rust_sources),
            wgsl: either(side_has_wgsl_sources),
            tree_sitter,
            ..EnabledParsers::default()
        },
        tsconfig: config.project.clone(),
        wgsl_config: capture::section(config.wgsl.as_ref())?,
        channels: config.channels.clone().unwrap_or_default(),
        preview_on_fault: args.flag("preview-faults").then_some(true),
        strict: args.flag("strict").then_some(true),
        extra_type_script,
        open_engine: Some(demand.open(raw, history_path_prefix)),
        ..ReportCheckOptions::default()
    })
}

fn authored_side(value: &Raw) -> Result<Option<&str>, String> {
    match value {
        Raw::Null => Err("Cannot read properties of null (reading 'side')".to_string()),
        other => Ok(other
            .as_map()
            .and_then(|map| map.get("side"))
            .and_then(Raw::as_str)),
    }
}

/// Whether a picture or the frame of the report is drawn from `side`. The errors are the ones
/// JavaScript throws for the same shapes.
pub(super) fn needs_side(document: &ReportDocument, side: FlowSide) -> Result<bool, String> {
    let pictures = match document.root.get("pictures") {
        None | Some(Raw::Null) => &[],
        Some(Raw::List(list)) => list.items.as_slice(),
        Some(_) => return Err("(doc.pictures ?? []).some is not a function".to_string()),
    };
    for picture in pictures {
        if authored_side(picture)? == Some(side.as_str()) {
            return Ok(true);
        }
    }
    archlens_report::sections::needs_side(document, side)
}
