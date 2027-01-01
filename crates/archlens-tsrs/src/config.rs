use std::collections::{BTreeMap, HashMap, HashSet};
use std::rc::Rc;
use std::sync::Arc;

use tsrs_core::{CompilerOptions, Tristate, tspath};
use tsrs_module::ResolutionHost;
use tsrs_tsoptions::{ParseConfigHost, get_parsed_command_line_of_config_file};
use tsrs_vfs::FS;

use archlens_types::ts::{TsProgramInput, VIRTUAL_ROOT};

mod options;
mod paths;

pub(crate) use self::options::member_compiler_options;
pub(crate) use self::paths::{
    normalize_posix_path, posix_dirname, posix_resolve, strip_virtual_root,
};

pub(crate) struct MemParseConfigHost {
    pub(crate) fs: Arc<dyn FS>,
    pub(crate) cwd: String,
}

impl ResolutionHost for MemParseConfigHost {
    fn fs(&self) -> &dyn FS {
        &*self.fs
    }
    fn get_current_directory(&self) -> &str {
        &self.cwd
    }
}

impl ParseConfigHost for MemParseConfigHost {
    fn fs(&self) -> &dyn FS {
        &*self.fs
    }
    fn get_current_directory(&self) -> &str {
        &self.cwd
    }
}

#[derive(Default)]
pub(crate) struct Projects {
    pub(crate) verbatim: HashMap<String, bool>,
    pub(crate) owners: HashMap<String, Vec<Rc<CompilerOptions>>>,
    pub(crate) outputs: HashMap<String, Option<String>>,
    pub(crate) uncertain_outputs: HashSet<String>,
}

impl Projects {
    fn account_for_missing_outputs(
        &mut self,
        options: &CompilerOptions,
        valid: bool,
        omitted: &[String],
    ) {
        if !valid || (emits_to_directory(options) && options.root_dir.is_empty()) {
            // An unknown destination can compete anywhere in the snapshot.
            self.uncertain_outputs
                .insert(format!("{}/", options.out_dir.trim_end_matches('/')));
        } else {
            for file in omitted {
                if let Some(output) = output_path(options, file) {
                    self.outputs.insert(output, None);
                }
            }
        }
    }
}

fn emits_to_directory(options: &CompilerOptions) -> bool {
    options.no_emit != Tristate::True
        && options.emit_declaration_only != Tristate::True
        && !options.out_dir.is_empty()
}

fn output_path(options: &CompilerOptions, file: &str) -> Option<String> {
    if !emits_to_directory(options)
        || options.root_dir.is_empty()
        || !archlens_types::languages::is_compiler_source(file)
    {
        return None;
    }
    let suffix = file
        .strip_prefix(options.root_dir.trim_end_matches('/'))?
        .strip_prefix('/')?;
    let extension = tsrs_tsoptions::outputpaths::get_output_extension(file, options.jsx);
    Some(tspath::change_extension(
        &posix_resolve(&options.out_dir, suffix),
        extension,
    ))
}

/// The review program adds all captured scripts as roots. For emit decisions use
/// the compiler's actual project file lists, with inheritance and references.
pub(crate) fn captured_projects(
    host: &MemParseConfigHost,
    files: &HashSet<String>,
    selected: &str,
    omitted: &HashSet<String>,
) -> Projects {
    let omitted: Vec<_> = omitted
        .iter()
        .map(|path| posix_resolve(VIRTUAL_ROOT, path))
        .collect();
    let mut pending: Vec<_> = files
        .iter()
        .chain(&omitted)
        .filter(|path| {
            let name = archlens_engine::posix_path::basename(path);
            path.as_str() == selected
                || (!path.contains("/node_modules/")
                    && (name == "jsconfig.json"
                        || (name.starts_with("tsconfig") && name.ends_with(".json"))))
        })
        .cloned()
        .collect();
    let mut projects = HashMap::new();
    let mut bases = HashSet::new();
    let mut references = HashSet::new();
    let mut unresolved_dirs = HashSet::new();
    while let Some(path) = pending.pop() {
        if projects.contains_key(&path) {
            continue;
        }
        let (parsed, diagnostics) = if files.contains(&path) {
            get_parsed_command_line_of_config_file(&path, None, None, host, None)
        } else {
            Default::default()
        };
        let Some(parsed) = parsed else {
            // Without a file list, withhold answers under this config's directory.
            unresolved_dirs.insert(format!("{}/", posix_dirname(&path)));
            continue;
        };
        bases.extend(parsed.extended_source_files());
        for reference in parsed.resolved_project_reference_paths() {
            if references.insert(reference.clone()) {
                pending.push(reference.clone());
            }
        }
        // Removed flags (5102) cannot change verbatimModuleSyntax, but may affect resolution.
        let mut syntax_valid = true;
        let mut valid = parsed.content_mappers().is_empty();
        for d in diagnostics
            .iter()
            .chain(parsed.get_config_file_parsing_diagnostics().iter())
        {
            valid &= d.code() == 18003;
            syntax_valid &= matches!(d.code(), 18003 | 5102);
        }
        let option = parsed
            .compiler_options()
            .filter(|_| syntax_valid)
            .map(|options| options.verbatim_module_syntax == Tristate::True);
        projects.insert(path, (parsed, option, valid));
    }
    let mut result = Projects::default();
    if !unresolved_dirs.is_empty() {
        result.uncertain_outputs.insert("/".to_string());
    }
    let mut by_file = HashMap::new();
    let mut uncertain = HashSet::new();
    for (path, (project, option, valid)) in projects {
        // A base can still emit or shadow a dependency outside its child's include.
        let syntax_owner = !bases.contains(&path) || path == selected || references.contains(&path);
        let options = project.compiler_options();
        if let Some(o) = &options {
            result.account_for_missing_outputs(o, valid, &omitted);
        } else {
            result.uncertain_outputs.insert("/".to_string());
        }
        let options = options.filter(|_| valid).map(|o| Rc::new((*o).clone()));
        for file in project.file_names() {
            if let Some(rel) = strip_virtual_root(file)
                && !unresolved_dirs.iter().any(|dir| file.starts_with(dir))
            {
                if syntax_owner {
                    by_file
                        .entry(rel.to_string())
                        .and_modify(|previous| {
                            if *previous != option {
                                *previous = None;
                            }
                        })
                        .or_insert(option);
                }
                let Some(options) = &options else {
                    uncertain.insert(rel.to_string());
                    continue;
                };
                result
                    .owners
                    .entry(rel.to_string())
                    .or_default()
                    .push(Rc::clone(options));
                if let Some(output) = output_path(options, file) {
                    result
                        .outputs
                        .entry(output)
                        .and_modify(|old| {
                            if old.as_deref() != Some(rel) {
                                *old = None;
                            }
                        })
                        .or_insert_with(|| Some(rel.to_string()));
                }
            }
        }
    }
    result.owners.retain(|file, _| !uncertain.contains(file));
    result.verbatim = by_file
        .into_iter()
        .filter_map(|(file, option)| Some((file, option?)))
        .collect();
    result
}

#[derive(Clone, Debug)]
pub(crate) struct ParsedCapturedConfig {
    pub(crate) options: CompilerOptions,
    pub(crate) base_url: Option<String>,
    /// `options.paths["*"]` was added here, for `baseUrl`.
    pub(crate) base_url_pattern: bool,
    pub(crate) diagnostics: Vec<String>,
    pub(crate) config_error: Option<String>,
    pub(crate) configured_files: Vec<String>,
    pub(crate) parsed_file_names: Vec<String>,
}

fn format_ts_diagnostic(d: &tsrs_ast::Diagnostic) -> String {
    let text = d
        .localize()
        .replace(&format!("{VIRTUAL_ROOT}/"), "/__snapshot__/");
    format!("TS{}: {text}", d.code())
}

struct ConfigParseState {
    options: CompilerOptions,
    origins: paths::PathOrigins,
    diagnostics: Vec<String>,
    config_error: Option<String>,
    parsed_file_names: Vec<String>,
}

fn captured_config_path(
    input: &TsProgramInput,
    abs_files: &HashMap<String, &str>,
) -> Result<Option<String>, String> {
    let config_file = match &input.tsconfig {
        Some(ts) => {
            if ts.trim().is_empty() {
                return Err("TypeScript config path must be non-empty.".to_string());
            }
            let abs = posix_resolve(VIRTUAL_ROOT, ts);
            if strip_virtual_root(&abs).is_none() {
                return Err(format!(
                    "TypeScript config path escapes the snapshot root: {ts}"
                ));
            }
            if !abs_files.contains_key(&abs) {
                return Err(format!(
                    "TypeScript config is unavailable in snapshot: {ts}"
                ));
            }
            Some(abs)
        }
        None => None,
    };
    Ok(config_file)
}

fn load_config_file(
    input: &TsProgramInput,
    fs: &Arc<dyn FS>,
    abs_files: &HashMap<String, &str>,
    cfg_path: &str,
    state: &mut ConfigParseState,
) -> Result<(), String> {
    let cfg_text = abs_files.get(cfg_path).copied().unwrap_or("");
    if let Some(msg) = paths::read_config_syntax_error(cfg_path, cfg_text) {
        if !input.review || input.require_valid_config {
            return Err(format!(
                "Invalid TypeScript config ({}): {msg}",
                input.tsconfig.as_deref().unwrap_or("")
            ));
        }
        state.config_error = Some(msg.clone());
        state.diagnostics.push(msg);
    } else {
        let parse_host = MemParseConfigHost {
            fs: Arc::clone(fs),
            cwd: VIRTUAL_ROOT.to_string(),
        };
        let (parsed_opt, parse_diags) =
            get_parsed_command_line_of_config_file(cfg_path, None, None, &parse_host, None);

        let mut visited = HashMap::new();
        state.origins = paths::collect_path_origins(abs_files, cfg_path, &mut visited);

        if let Some(parsed) = parsed_opt {
            if let Some(parsed_opts) = parsed.compiler_options() {
                state.options =
                    options::merge_captured_options((*parsed_opts).clone(), input.review);
            }
            for f in parsed.file_names() {
                state.parsed_file_names.push(f.clone());
            }
            let raw_errors: Vec<_> = parse_diags
                .iter()
                .chain(parsed.errors.iter())
                .filter(|d| {
                    let code = d.code();
                    if code == 18003 {
                        return false;
                    }
                    if state.origins.base_url.is_some()
                        && code == 5102
                        && d.localize().contains("baseUrl")
                    {
                        return false;
                    }
                    true
                })
                .map(|d| format_ts_diagnostic(d))
                .collect();
            state.diagnostics.extend(raw_errors);
            if !parsed.content_mappers().is_empty() {
                state.diagnostics.push(
                    "TS18068: Content mappers require the '--runExternalCode' command line flag to be enabled."
                        .to_string(),
                );
            }
        } else {
            let msg = parse_diags
                .first()
                .map(|d| format_ts_diagnostic(d))
                .unwrap_or_else(|| format!("Failed to parse TypeScript config: {cfg_path}"));
            if !input.review || input.require_valid_config {
                return Err(format!(
                    "Invalid TypeScript config ({}): {msg}",
                    input.tsconfig.as_deref().unwrap_or("")
                ));
            }
            state.config_error = Some(msg.clone());
            state.diagnostics.push(msg);
        }
    }
    Ok(())
}

pub(crate) fn parse_captured_config(
    input: &TsProgramInput,
    fs: Arc<dyn FS>,
    abs_files: &HashMap<String, &str>,
) -> Result<ParsedCapturedConfig, String> {
    let config_file = captured_config_path(input, abs_files)?;
    let mut state = ConfigParseState {
        options: options::initial_compiler_options(input.review),
        origins: paths::PathOrigins::default(),
        diagnostics: Vec::new(),
        config_error: None,
        parsed_file_names: Vec::new(),
    };

    if let Some(ref cfg_path) = config_file {
        load_config_file(input, &fs, abs_files, cfg_path, &mut state)?;
    }

    if input.require_valid_config && !state.diagnostics.is_empty() {
        return Err(format!(
            "Invalid TypeScript config ({}): {}",
            input.tsconfig.as_deref().unwrap_or(""),
            state.diagnostics.join("\n")
        ));
    }

    let origins = state.origins;
    let (base_url, base_url_pattern) = options::finish_captured_options(
        &mut state.options,
        input,
        config_file.as_deref(),
        origins,
    );

    let mut configured_files = Vec::new();
    if state.diagnostics.is_empty() {
        for f in &state.parsed_file_names {
            if abs_files.contains_key(f)
                && let Some(rel) = strip_virtual_root(f)
            {
                configured_files.push(rel.to_string());
            }
        }
    }

    Ok(ParsedCapturedConfig {
        options: state.options,
        base_url,
        base_url_pattern,
        diagnostics: state.diagnostics,
        config_error: state.config_error,
        configured_files,
        parsed_file_names: state.parsed_file_names,
    })
}

/// Index captured files by virtual absolute path, borrowing their contents so that the
/// compiler's in-memory filesystem holds the only copy.
pub(crate) fn build_abs_file_map(files: &BTreeMap<String, String>) -> HashMap<String, &str> {
    files
        .iter()
        .map(|(rel, text)| {
            let text = text.strip_prefix('\u{feff}').unwrap_or(text);
            (tspath::combine_paths(VIRTUAL_ROOT, &[rel]), text)
        })
        .collect()
}
