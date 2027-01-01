use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use tsrs_ast::SourceFile;
use tsrs_compiler::{
    Program, ProgramOptions, ProgramRegions, free_unshared_program, new_compiler_host, new_program,
};
use tsrs_core::arena::Region;
use tsrs_core::{Context, P, ScriptTarget, Tristate, tspath};
use tsrs_tsoptions::new_parsed_command_line;
use tsrs_vfs::{FS, vfstest};

use crate::config::{
    ParsedCapturedConfig, build_abs_file_map, parse_captured_config, strip_virtual_root,
};
use crate::resolver::{CapturedResolutionContext, CapturedWorkspaceResolver};
use crate::ts7_libs::{TS7_LIB_VIRTUAL_DIR, Ts7LibFs, is_ts7_lib_path, library_roots};
use crate::utf16::Utf16Index;
use archlens_types::ts::{TsProgramInput, VIRTUAL_ROOT};

use super::{TsProgram, TsProgramError, depth};

pub(super) fn open(input: &TsProgramInput) -> Result<TsProgram, TsProgramError> {
    let config_region = Region::new_scratch(64 << 10);
    let config_scope = config_region.enter();

    let abs_files = build_abs_file_map(&input.files);
    let abs_paths: Arc<HashSet<String>> = Arc::new(abs_files.keys().cloned().collect());
    let abs_vec: Vec<(String, String)> = abs_files
        .iter()
        .map(|(k, v)| (k.clone(), v.to_string()))
        .collect();
    let mem_fs = vfstest::from_map(abs_vec, true);
    let wrapped_fs: Arc<dyn FS> = Arc::new(Ts7LibFs::new(mem_fs));

    let mut parsed_cfg = parse_captured_config(input, Arc::clone(&wrapped_fs), &abs_files)
        .map_err(TsProgramError::InvalidConfig)?;

    let resolution = Arc::new(CapturedResolutionContext::new(
        Arc::clone(&wrapped_fs),
        input,
        &abs_files,
        Arc::clone(&abs_paths),
        &parsed_cfg,
    ));
    drop(abs_files);

    let (raw, loader_regions, ctx) =
        create_program(input, &parsed_cfg, &wrapped_fs, &abs_paths, &resolution)?;

    // Mirror ts7-host.js TS5108 removed-target check (e.g. target < ES2015).
    let target = parsed_cfg.options.target;
    if target != ScriptTarget::NONE && target.0 < ScriptTarget::ES2015.0 {
        let err = removed_target_error(raw, target);
        if !input.review || input.require_valid_config {
            drop(config_scope);
            unsafe { free_unshared_program(raw) };
            drop(loader_regions);
            drop(config_region);
            return Err(TsProgramError::InvalidConfig(format!(
                "Invalid TypeScript config ({}): {err}",
                input.tsconfig.as_deref().unwrap_or("")
            )));
        }
        parsed_cfg.config_error = Some(err.clone());
        parsed_cfg.diagnostics.push(err);
        parsed_cfg.configured_files.clear();
    }

    let user_sources = collect_user_sources(raw, &abs_paths);
    for &sf in &user_sources {
        let rel = strip_virtual_root(sf.file_name()).unwrap_or_else(|| sf.file_name());
        if let Err(err) = depth::check_ast_depth(rel, sf) {
            drop(config_scope);
            unsafe { free_unshared_program(raw) };
            drop(loader_regions);
            drop(config_region);
            return Err(err);
        }
    }
    let (mut utf16_by_path, user_source_by_rel) = index_user_sources(&user_sources);

    let (syntactic_diagnostics, syntactic_diagnostic_files) =
        collect_syntactic_diagnostics(raw, &ctx, &mut utf16_by_path);

    let base_url_compatibility = parsed_cfg
        .base_url
        .as_ref()
        .map(|_| "typescript-5.9".to_string());

    drop(config_scope);

    Ok(TsProgram {
        raw,
        abs_paths,
        resolution,
        configured_files: parsed_cfg.configured_files,
        config_diagnostics: parsed_cfg.diagnostics,
        config_error: parsed_cfg.config_error,
        base_url_compatibility,
        syntactic_diagnostics,
        syntactic_diagnostic_files,
        utf16_by_path,
        user_sources,
        user_source_by_rel,
        loader_regions: Some(loader_regions),
        config_region: Some(config_region),
    })
}

fn create_program(
    input: &TsProgramInput,
    parsed_cfg: &ParsedCapturedConfig,
    wrapped_fs: &Arc<dyn FS>,
    abs_paths: &HashSet<String>,
    resolution: &Arc<CapturedResolutionContext>,
) -> Result<(&'static Program, Arc<ProgramRegions>, Context), TsProgramError> {
    let mut root_set: HashSet<String> = HashSet::new();
    let mut roots: Vec<String> = Vec::new();
    if let Some(ref explicit_roots) = input.source_roots {
        for rel in explicit_roots {
            let abs = tspath::combine_paths(VIRTUAL_ROOT, &[rel]);
            if abs_paths.contains(&abs) && root_set.insert(abs.clone()) {
                roots.push(abs);
            }
        }
    } else {
        for f in &parsed_cfg.parsed_file_names {
            if abs_paths.contains(f) && root_set.insert(f.clone()) {
                roots.push(f.clone());
            }
        }
        for rel in input.files.keys() {
            if depth::is_code_file(rel) {
                let abs = tspath::combine_paths(VIRTUAL_ROOT, &[rel]);
                if root_set.insert(abs.clone()) {
                    roots.push(abs);
                }
            }
        }
    }

    // As arch-engine: the libraries are roots after the project's files, so that where a
    // script declares a global the library has too, the script's declaration is the one.
    let mut program_options = parsed_cfg.options.clone();
    if program_options.no_lib != Tristate::True {
        roots.extend(library_roots(&program_options));
        program_options.lib = None;
        program_options.no_lib = Tristate::True;
    }

    let pcl = new_parsed_command_line(
        P::new(program_options),
        roots,
        Vec::new(),
        tspath::ComparePathsOptions {
            use_case_sensitive_file_names: true,
            current_directory: VIRTUAL_ROOT.to_string(),
        },
    );

    let default_lib = TS7_LIB_VIRTUAL_DIR.to_string();
    let host = new_compiler_host(
        VIRTUAL_ROOT,
        Arc::clone(wrapped_fs),
        &default_lib,
        None,
        None,
        // The rebuilt command line omits mappers, and the host gets no mapper project.
        None,
    );
    let loader_regions = Arc::new(ProgramRegions::default());
    let mut prog_opts = ProgramOptions::new(P::new(pcl), host);
    prog_opts.checker_regions = true;
    prog_opts.checker_diagnostic_regions = true;
    prog_opts.regions = Some(Arc::clone(&loader_regions));
    let res_for_factory = Arc::clone(resolution);
    prog_opts.create_module_resolver = Some(Arc::new(move |opts| {
        Box::new(CapturedWorkspaceResolver::new(
            opts,
            Arc::clone(&res_for_factory),
        ))
    }));

    let ctx = Context::default();
    let raw = new_program(&ctx, prog_opts)
        .map_err(|err| TsProgramError::InvalidConfig(format!("Program creation failed: {err}")))?;
    Ok((raw, loader_regions, ctx))
}

fn removed_target_error(raw: &'static Program, target: ScriptTarget) -> String {
    let removed = raw
        .get_program_diagnostics()
        .into_iter()
        .find(|d| d.code() == 5108 && d.localize().contains("target="));
    match removed {
        Some(d) => format!("TS{}: {}", d.code(), d.localize()),
        None => format!("Unsupported TypeScript target: {target:?}"),
    }
}

fn collect_user_sources(raw: &'static Program, abs_paths: &HashSet<String>) -> Vec<P<SourceFile>> {
    let mut user_sources: Vec<P<SourceFile>> = raw
        .get_source_files()
        .iter()
        .copied()
        .filter(|sf| {
            !raw.is_source_file_default_library(sf.path())
                && !is_ts7_lib_path(sf.file_name())
                && !sf.file_name().starts_with("bundled:///")
                && abs_paths.contains(sf.file_name())
        })
        .collect();
    user_sources.sort_by(|a, b| a.file_name().cmp(b.file_name()));
    user_sources
}

fn index_user_sources(
    user_sources: &[P<SourceFile>],
) -> (HashMap<String, Utf16Index>, HashMap<String, P<SourceFile>>) {
    let mut utf16_by_path = HashMap::with_capacity(user_sources.len());
    let mut user_source_by_rel = HashMap::with_capacity(user_sources.len());
    for &sf in user_sources {
        if let Some(rel) = strip_virtual_root(sf.file_name()) {
            user_source_by_rel.insert(rel.to_string(), sf);
        }
        utf16_by_path.insert(sf.file_name().to_string(), Utf16Index::new(sf.text()));
    }
    (utf16_by_path, user_source_by_rel)
}

fn collect_syntactic_diagnostics(
    raw: &'static Program,
    ctx: &Context,
    utf16_by_path: &mut HashMap<String, Utf16Index>,
) -> (Vec<String>, Vec<String>) {
    // Syntactic diagnostics matching ts7-host.js syntaxMessages()
    let mut syntactic_diagnostics = Vec::new();
    let mut affected_files: HashSet<String> = HashSet::new();
    for diag in raw.get_syntactic_diagnostics(ctx, None) {
        let file_rel = diag
            .file()
            .and_then(|sf| strip_virtual_root(sf.file_name()).map(|s| s.to_string()));
        if let Some(ref f) = file_rel {
            affected_files.insert(f.clone());
        }
        let line_part = match (diag.file(), diag.pos()) {
            (Some(sf), Some(byte_pos)) => {
                let idx = utf16_by_path
                    .entry(sf.file_name().to_string())
                    .or_insert_with(|| Utf16Index::new(sf.text()));
                let u16_pos = idx.byte_to_utf16(byte_pos);
                let (line, _) = idx.line_and_col_u16(u16_pos);
                format!(":{line}")
            }
            _ => String::new(),
        };
        let prefix = file_rel.as_deref().unwrap_or("<project>");
        syntactic_diagnostics.push(format!("{prefix}{line_part}: {}", diag.localize()));
    }
    let mut syntactic_diagnostic_files: Vec<String> = affected_files.into_iter().collect();
    syntactic_diagnostic_files.sort();
    (syntactic_diagnostics, syntactic_diagnostic_files)
}
