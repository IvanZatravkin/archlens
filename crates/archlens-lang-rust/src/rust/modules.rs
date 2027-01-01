use std::collections::BTreeMap;

use rustc_hash::FxHashMap;

use crate::rust::syntax::{ModuleBlockSummary, RustSummaryCache, extract_batch};
use crate::rust::types::{RustCrateInput, RustTreeRoot};
use crate::rust::{CrateSpec, DeclaredMod, ModuleBlock, discover_modules};
use archlens_engine::snapshot::js_cmp;
use archlens_types::rust::{RustTreeLimit, RustTreeModule};

pub(super) mod nodes;
mod tree;

pub(crate) use nodes::{ImportedSymbol, ModNode};

pub(crate) struct ModuleCollection {
    pub(crate) modules: Vec<RustTreeModule>,
    pub(crate) mod_nodes: Vec<ModNode>,
    pub(crate) module_id_by_node: FxHashMap<String, String>,
    pub(crate) use_cfg: FxHashMap<String, String>,
    pub(crate) limits: Vec<RustTreeLimit>,
}

pub(super) fn root_key(manifest: &str, path: &str) -> String {
    format!("{manifest}\0{path}")
}

impl ModuleBlock for &ModuleBlockSummary {
    fn declarations(&self) -> impl Iterator<Item = DeclaredMod<'_, Self>> {
        self.mod_decls.iter().map(|decl| DeclaredMod {
            name: &decl.name,
            path: decl.path_attr.as_deref(),
            body: decl.inline_body.as_deref(),
            position: (decl.line, decl.column),
            // The crate tree uses own_cfg for conditions and diagnostics.
            in_cfg_test: false,
        })
    }
}

pub(crate) fn collect_rust_modules(
    files: &BTreeMap<String, String>,
    inventory: &[String],
    cache: Option<&RustSummaryCache>,
    roots: &[RustTreeRoot],
    crate_inputs: &[RustCrateInput],
) -> ModuleCollection {
    let mut source_modules: Vec<&str> = files
        .keys()
        .filter(|file| file.ends_with(".rs"))
        .map(String::as_str)
        .collect();
    source_modules.sort_by(|a, b| js_cmp(a, b));
    let parse_inputs: Vec<(&str, &str)> = source_modules
        .iter()
        .map(|&file| (file, files[file].as_str()))
        .collect();
    let summaries = extract_batch(cache, &parse_inputs);

    let mut target_by_key: FxHashMap<String, &RustTreeRoot> = FxHashMap::default();
    for root in roots {
        target_by_key.insert(root_key(&root.manifest, &root.file), root);
    }
    let crate_specs: Vec<CrateSpec<'_>> = crate_inputs
        .iter()
        .map(|krate| CrateSpec {
            manifest: &krate.manifest,
            directory: &krate.directory,
            lib_root: krate.lib_root.as_deref(),
            target_roots: &krate.target_roots,
            target_paths: krate
                .targets
                .iter()
                .map(|target| target.path.as_str())
                .collect(),
        })
        .collect();
    let discovered = discover_modules(&source_modules, &crate_specs, |file| {
        let summary = summaries.get(file)?.as_ref()?;
        Some((&summary.body, summary.has_error))
    });
    let walked = tree::walk_roots(
        &discovered,
        files,
        inventory,
        roots,
        &target_by_key,
        &summaries,
    );
    let (mod_nodes, module_id_by_node) =
        nodes::build_mod_nodes(&discovered, &walked, &target_by_key, &summaries);

    ModuleCollection {
        modules: walked.modules,
        mod_nodes,
        module_id_by_node,
        use_cfg: walked.use_cfg,
        limits: walked.limits,
    }
}
