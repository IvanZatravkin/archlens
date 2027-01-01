use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex};

use serde_json::Value;
use tsrs_core::{CompilerOptions, P};
use tsrs_module::ResolverOptions;
use tsrs_vfs::FS;

use super::candidates::{WorkspacePackageMeta, candidate_files, is_code_ext, mapped_paths};
use super::specifiers::{
    dependencies, is_bare_specifier, is_node_builtin, package_name_of, relative_from,
};
use super::workspace::{
    Listed, ROOT_MANIFEST, WorkspaceMembership, discover_workspace_membership, locked_types,
    override_selectors,
};
use crate::config::{
    MemParseConfigHost, ParsedCapturedConfig, member_compiler_options, normalize_posix_path,
    posix_dirname, posix_resolve, strip_virtual_root,
};
use archlens_types::ts::{
    ModuleTarget, ModuleTargetState, ResolutionLimit, TsProgramInput, VIRTUAL_ROOT,
};

/// Shared resolution context used both inside `ProgramOptions::create_module_resolver` and
/// when classifying module targets during evidence collection.
pub(crate) struct CapturedResolutionContext {
    pub(crate) abs_paths: Arc<HashSet<String>>,
    pub(crate) links: Arc<BTreeMap<String, String>>,
    pub(crate) omitted_files: HashSet<String>,
    pub(crate) inventory_resources: HashSet<String>,
    pub(crate) declared_deps: HashSet<String>,
    pub(super) member_deps: HashSet<String>,
    pub(super) locked_types: HashSet<String>,
    pub(crate) options: CompilerOptions,
    pub(crate) base_url: Option<String>,
    /// `options.paths["*"]` is the one added for `baseUrl`, which a missing import doesn't name.
    base_url_pattern: bool,
    pub(crate) host: MemParseConfigHost,
    pub(crate) membership: WorkspaceMembership,
    pub(super) workspace_pkgs: HashMap<String, WorkspacePackageMeta>,
    limits: Mutex<Vec<ResolutionLimit>>,
    seen_limits: Mutex<HashSet<(Option<String>, String)>>,
}

impl CapturedResolutionContext {
    pub(crate) fn new(
        fs: Arc<dyn FS>,
        input: &TsProgramInput,
        abs_files: &HashMap<String, &str>,
        abs_paths: Arc<HashSet<String>>,
        config: &ParsedCapturedConfig,
    ) -> Self {
        let links = Arc::new(input.links.clone());
        let uncaptured = &input.uncaptured;
        let options = config.options.clone();
        let omitted_files: HashSet<String> = input.omitted.iter().cloned().collect();
        let inventory_resources = uncaptured
            .iter()
            .filter(|u| {
                u.kind == "file"
                    && u.reason == "not-selected"
                    && !omitted_files.contains(&u.path)
                    && !u.path.to_ascii_lowercase().ends_with(".json")
                    && !u.path.split('/').any(|s| s == "node_modules")
            })
            .map(|u| u.path.clone())
            .collect();
        let declared_deps = abs_files
            .get(&posix_resolve(VIRTUAL_ROOT, ROOT_MANIFEST))
            .and_then(|t| serde_json::from_str::<Value>(t).ok())
            .map(|v| dependencies(&v).map(|(name, _)| name.clone()).collect())
            .unwrap_or_default();

        // Not the compiler's text: arch-engine reads these files with their byte order mark.
        let mut membership = discover_workspace_membership(&Listed {
            files: &input.files,
            links: &input.links,
            uncaptured,
        });
        let member_dirs: HashSet<&str> = membership.members.values().map(|s| s.as_str()).collect();
        let mut workspace_pkgs = HashMap::new();
        let mut member_deps = HashSet::new();
        let mut local = HashSet::new();
        for (abs, text) in abs_files.iter() {
            if !abs.ends_with("/package.json") {
                continue;
            }
            let dir_abs = posix_dirname(abs);
            let rel_dir = strip_virtual_root(&dir_abs).unwrap_or("");
            let Ok(manifest) = serde_json::from_str::<Value>(text) else {
                continue;
            };
            if rel_dir.is_empty() {
                for map in [
                    &manifest["overrides"],
                    &manifest["resolutions"],
                    &manifest["pnpm"]["overrides"],
                ] {
                    override_selectors(map, &mut membership.redirects);
                }
            }
            if let Some(name) = manifest["name"].as_str() {
                local.insert(name.to_owned());
            }
            for (name, version) in dependencies(&manifest) {
                // File, link, workspace and npm aliases can redirect an ordinary package name.
                if !version.as_str().is_some_and(|v| {
                    v.trim()
                        .starts_with(|c: char| c.is_ascii_digit() || "^~*<>=".contains(c))
                        && !v.contains([':', '/', '\\'])
                }) {
                    local.insert(name.clone());
                } else if member_dirs.contains(rel_dir) {
                    member_deps.insert(name.clone());
                }
            }
            if manifest.get("imports").is_none() && !member_dirs.contains(rel_dir) {
                continue;
            }
            if let Some(local_opts) =
                member_compiler_options(Arc::clone(&fs), abs_files, &dir_abs, &options)
            {
                workspace_pkgs.insert(
                    dir_abs.clone(),
                    WorkspacePackageMeta {
                        dir_abs,
                        manifest,
                        options: local_opts,
                    },
                );
            }
        }

        let locked_types = locked_types(input, &mut local);
        Self {
            abs_paths,
            links,
            omitted_files,
            inventory_resources,
            declared_deps,
            member_deps: member_deps.difference(&local).cloned().collect(),
            locked_types,
            options,
            base_url: config.base_url.clone(),
            base_url_pattern: config.base_url_pattern,
            host: MemParseConfigHost {
                fs,
                cwd: VIRTUAL_ROOT.to_string(),
            },
            membership,
            workspace_pkgs,
            limits: Mutex::new(Vec::new()),
            seen_limits: Mutex::new(HashSet::new()),
        }
    }

    pub(crate) fn cloned_limits(&self) -> Vec<ResolutionLimit> {
        self.limits.lock().unwrap().clone()
    }

    pub(crate) fn workspace_errors(&self) -> &[ResolutionLimit] {
        &self.membership.errors
    }

    pub(super) fn resolver_options(&self) -> ResolverOptions<'_> {
        ResolverOptions::new(&self.host, P::new(self.options.clone()))
    }

    pub(crate) fn record_limit(&self, file: Option<String>, detail: String) {
        let mut seen = self.seen_limits.lock().unwrap();
        if seen.insert((file.clone(), detail.clone())) {
            self.limits
                .lock()
                .unwrap()
                .push(ResolutionLimit { file, detail });
        }
    }

    pub(crate) fn captured_target(&self, abs_file: &str) -> ModuleTarget {
        let Some(rel) = strip_virtual_root(abs_file) else {
            return ModuleTarget {
                state: ModuleTargetState::LocalMissing,
                file: None,
                reason: Some("outside the captured project".to_string()),
                candidates: None,
            };
        };
        let logical = self.links.get(rel).map(|s| s.as_str()).unwrap_or(rel);
        let is_nm = logical.split('/').any(|s| s == "node_modules");
        ModuleTarget {
            state: if is_nm {
                ModuleTargetState::External
            } else {
                ModuleTargetState::Internal
            },
            file: Some(logical.to_string()),
            reason: None,
            candidates: None,
        }
    }

    pub(crate) fn missing_target(&self, name: &str, containing_dir_abs: &str) -> ModuleTarget {
        let mapped = mapped_paths(&self.options, name)
            .filter(|(pattern, _)| !(self.base_url_pattern && pattern == "*"));
        let is_rel = !is_bare_specifier(name);
        let local = if let Some(rest) = name.strip_prefix('/') {
            posix_resolve(VIRTUAL_ROOT, rest)
        } else {
            posix_resolve(containing_dir_abs, name)
        };
        let paths: Vec<String> = if is_rel {
            vec![local]
        } else if let Some((_, ref targets)) = mapped {
            targets.clone()
        } else {
            Vec::new()
        };
        let base: Vec<String> = if !is_rel && mapped.is_none() {
            self.base_url
                .as_deref()
                .map(|bu| vec![posix_resolve(bu, name)])
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        let candidates: Vec<String> = paths
            .iter()
            .map(|p| relative_from(VIRTUAL_ROOT, p))
            .collect();

        if let Some(target) = self.existing_or_omitted_target(&paths, &base) {
            return target;
        }
        if is_rel {
            return ModuleTarget {
                state: ModuleTargetState::LocalMissing,
                file: None,
                reason: Some("relative/absolute project import".to_string()),
                candidates: Some(candidates),
            };
        }
        if name.starts_with('#') && mapped.is_none() {
            return self.private_import_missing(name, containing_dir_abs);
        }
        let builtin = is_node_builtin(name);
        let known = self.declared_deps.contains(&package_name_of(name));
        if let Some((pattern, _)) = mapped
            && !(pattern == "*" && (builtin || known))
        {
            return ModuleTarget {
                state: ModuleTargetState::LocalMissing,
                file: None,
                reason: Some(format!("tsconfig paths: {pattern}")),
                candidates: Some(candidates),
            };
        }
        for entry in &base {
            if let Some(rel) = strip_virtual_root(entry)
                && candidate_files(entry)
                    .iter()
                    .any(|c| self.abs_paths.contains(c))
            {
                return ModuleTarget {
                    state: ModuleTargetState::LocalMissing,
                    file: None,
                    reason: Some(
                        "baseUrl target present in inventory but unavailable to compiler"
                            .to_string(),
                    ),
                    candidates: Some(vec![rel.to_string()]),
                };
            }
        }
        if builtin || known {
            return ModuleTarget {
                state: ModuleTargetState::External,
                file: None,
                reason: Some(if builtin {
                    "Node built-in".to_string()
                } else {
                    "declared package".to_string()
                }),
                candidates: None,
            };
        }
        ModuleTarget {
            state: ModuleTargetState::Unclassified,
            file: None,
            reason: Some(super::BARE_MODULE_WITHOUT_RESOLUTION_REASON.to_string()),
            candidates: None,
        }
    }

    fn existing_or_omitted_target(
        &self,
        paths: &[String],
        base: &[String],
    ) -> Option<ModuleTarget> {
        for target in paths.iter().chain(base.iter()) {
            let Some(rel) = strip_virtual_root(target) else {
                continue;
            };
            if !is_code_ext(target)
                && (self.abs_paths.contains(target) || self.inventory_resources.contains(rel))
            {
                return Some(self.captured_target(target));
            }
            for cand in candidate_files(target) {
                if let Some(cand_rel) = strip_virtual_root(&cand)
                    && self.omitted_files.contains(cand_rel)
                {
                    return Some(ModuleTarget {
                        state: ModuleTargetState::Uncaptured,
                        file: Some(cand_rel.to_string()),
                        reason: None,
                        candidates: None,
                    });
                }
            }
        }
        None
    }

    fn private_import_missing(&self, name: &str, containing_dir_abs: &str) -> ModuleTarget {
        if let Some(scope) = self.private_scope(containing_dir_abs) {
            let rel = strip_virtual_root(&scope).unwrap_or("").to_string();
            return ModuleTarget {
                state: ModuleTargetState::LocalMissing,
                file: None,
                reason: Some(format!(
                    "captured package does not resolve {name} in the requested mode"
                )),
                candidates: Some(vec![rel]),
            };
        }
        ModuleTarget {
            state: ModuleTargetState::LocalMissing,
            file: None,
            reason: Some(
                "package-private import requires captured package imports mapping".to_string(),
            ),
            candidates: Some(Vec::new()),
        }
    }

    pub(crate) fn workspace_missing_target(&self, name: &str) -> Option<ModuleTarget> {
        if name.starts_with('.') || name.starts_with('/') || name.contains('?') {
            return None;
        }
        let pkg_name = package_name_of(name);
        if let Some(amb) = self.membership.ambiguous.get(&pkg_name) {
            return Some(ModuleTarget {
                state: ModuleTargetState::LocalMissing,
                file: None,
                reason: Some(format!("ambiguous workspace package {pkg_name}")),
                candidates: Some(amb.clone()),
            });
        }
        if let Some(member_rel) = self.membership.members.get(&pkg_name) {
            return Some(ModuleTarget {
                state: ModuleTargetState::LocalMissing,
                file: None,
                reason: Some(format!(
                    "captured package does not resolve {name} in the requested mode"
                )),
                candidates: Some(vec![member_rel.clone()]),
            });
        }
        None
    }

    pub(super) fn private_scope(&self, importer_dir: &str) -> Option<String> {
        let mut current = normalize_posix_path(importer_dir);
        loop {
            let candidate = format!("{current}/package.json");
            if self.abs_paths.contains(&candidate) {
                return Some(current);
            }
            let parent = posix_dirname(&current);
            if parent == current {
                return None;
            }
            current = parent;
        }
    }
}
