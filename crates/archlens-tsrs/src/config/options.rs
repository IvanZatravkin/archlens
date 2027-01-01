use std::collections::HashMap;
use std::sync::Arc;

use indexmap::IndexMap;
use tsrs_core::collections::OrderedMap;
use tsrs_core::{
    CompilerOptions, JsxEmit, ModuleKind, ModuleResolutionKind, ScriptTarget, Tristate,
};
use tsrs_tsoptions::get_parsed_command_line_of_config_file;
use tsrs_vfs::FS;

use super::MemParseConfigHost;
use super::paths::{self, PathOrigins};
use archlens_types::ts::{TsProgramInput, VIRTUAL_ROOT};

pub(super) fn initial_compiler_options(review: bool) -> CompilerOptions {
    let mut options = CompilerOptions::default();
    if review {
        options.target = ScriptTarget::ES_NEXT;
        options.module = ModuleKind::ES_NEXT;
        options.jsx = JsxEmit::PRESERVE;
        options.strict = Tristate::True;
    }
    options
}

pub(super) fn merge_captured_options(mut merged: CompilerOptions, review: bool) -> CompilerOptions {
    if review {
        if merged.target == ScriptTarget::NONE {
            merged.target = ScriptTarget::ES_NEXT;
        }
        if merged.module == ModuleKind::NONE {
            merged.module = ModuleKind::ES_NEXT;
        }
        if merged.jsx == JsxEmit::NONE {
            merged.jsx = JsxEmit::PRESERVE;
        }
        if merged.strict == Tristate::Unknown {
            merged.strict = Tristate::True;
        }
    }
    merged
}

pub(super) fn finish_captured_options(
    options: &mut CompilerOptions,
    input: &TsProgramInput,
    config_file: Option<&str>,
    origins: PathOrigins,
) -> (Option<String>, bool) {
    if let Some(cfg_path) = config_file {
        options.config_file_path = cfg_path.to_string();
    }
    if input.review {
        options.allow_js = Tristate::True;
        options.skip_lib_check = Tristate::True;
    }
    options.no_emit = Tristate::True;

    let base_url = input
        .base_url_override
        .as_deref()
        .map(|b| paths::posix_resolve(VIRTUAL_ROOT, b))
        .or(origins.base_url);

    // Rewrite `paths` to absolute paths preserving declared order and baseUrl fallback.
    let mut final_paths: IndexMap<String, Option<Vec<String>>> = IndexMap::new();
    if let Some(existing_paths) = options.paths.as_ref() {
        let base_dir = base_url
            .clone()
            .or(origins.paths_base_path.clone())
            .unwrap_or_else(|| VIRTUAL_ROOT.to_string());
        let mut ordered_keys: Vec<String> = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for k in &origins.path_order {
            if existing_paths.contains_key(k.as_str()) && seen.insert(k.clone()) {
                ordered_keys.push(k.clone());
            }
        }
        for (k, _) in existing_paths.iter() {
            if seen.insert(k.clone()) {
                ordered_keys.push(k.clone());
            }
        }
        for key in ordered_keys {
            if let Some(targets_opt) = existing_paths.get(&key) {
                let abs_targets: Vec<String> = targets_opt
                    .as_deref()
                    .unwrap_or(&[])
                    .iter()
                    .map(|t| paths::posix_resolve(&base_dir, t))
                    .collect();
                final_paths.insert(key, Some(abs_targets));
            }
        }
    }
    let mut base_url_pattern = false;
    if let Some(ref bu) = base_url
        && !final_paths.contains_key("*")
    {
        base_url_pattern = true;
        final_paths.insert("*".to_string(), Some(vec![paths::posix_resolve(bu, "*")]));
    }
    if !final_paths.is_empty() {
        let mut om: OrderedMap<String, Option<Vec<String>>> = OrderedMap::default();
        for (k, v) in final_paths {
            om.insert(k, v);
        }
        options.paths = Some(Arc::new(om));
        options.paths_base_path = VIRTUAL_ROOT.to_string();
    }

    if options.module_resolution == ModuleResolutionKind::UNKNOWN {
        options.module_resolution = default_resolution(options.module);
    }

    (base_url, base_url_pattern)
}

fn default_resolution(module: ModuleKind) -> ModuleResolutionKind {
    match module {
        ModuleKind::NODE_NEXT => ModuleResolutionKind::NODE_NEXT,
        ModuleKind::NODE16 | ModuleKind::NODE18 | ModuleKind::NODE20 => {
            ModuleResolutionKind::NODE16
        }
        _ => ModuleResolutionKind::BUNDLER,
    }
}

/// Read a workspace member package's local tsconfig/jsconfig overrides (`rootDir`, `outDir`, `declarationDir`).
pub(crate) fn member_compiler_options(
    fs: Arc<dyn FS>,
    abs_files: &HashMap<String, &str>,
    member_dir: &str,
    caller: &CompilerOptions,
) -> Option<CompilerOptions> {
    let cfg_path = ["tsconfig.json", "jsconfig.json"]
        .into_iter()
        .map(|name| format!("{member_dir}/{name}"))
        .find(|p| abs_files.contains_key(p));
    let Some(cfg_path) = cfg_path else {
        return Some(caller.clone());
    };
    let cfg_text = abs_files.get(&cfg_path).copied().unwrap_or("");
    if paths::read_config_syntax_error(&cfg_path, cfg_text).is_some() {
        return None;
    }
    let parse_host = MemParseConfigHost {
        fs,
        cwd: member_dir.to_string(),
    };
    let (parsed_opt, diags) =
        get_parsed_command_line_of_config_file(&cfg_path, None, None, &parse_host, None);
    let parsed = parsed_opt?;
    let has_fatal = diags.iter().chain(parsed.errors.iter()).any(|d| {
        let code = d.code();
        code != 18003 && !(code == 5102 && d.localize().contains("baseUrl"))
    });
    if has_fatal {
        return None;
    }
    let member_opts = parsed.compiler_options()?;
    let mut out = caller.clone();
    out.config_file_path = cfg_path;
    out.root_dir = member_opts.root_dir.clone();
    out.out_dir = member_opts.out_dir.clone();
    if !member_opts.declaration_dir.is_empty() {
        out.declaration_dir = member_opts.declaration_dir.clone();
    }
    Some(out)
}
