use std::collections::BTreeMap;

use crate::rust::types::{RustCrateInput, RustCrateTarget, RustCrateUseDependency, RustTreeRoot};
use archlens_types::rust::{RustTreeCrate, RustTreeDependency, RustTreeLimit, RustTreeWorkspace};

mod dependencies;
mod roots;
mod workspace;

pub(super) struct CargoTree {
    pub(super) roots: Vec<RustTreeRoot>,
    pub(super) crates: Vec<RustTreeCrate>,
    pub(super) workspaces: Vec<RustTreeWorkspace>,
    pub(super) dependencies: Vec<RustTreeDependency>,
    pub(super) crate_inputs: Vec<RustCrateInput>,
    pub(super) use_dependencies: Vec<RustCrateUseDependency>,
    pub(super) limits: Vec<RustTreeLimit>,
}

pub(super) fn collect_cargo_tree(
    files: &BTreeMap<String, String>,
    inventory: &[String],
) -> Result<CargoTree, String> {
    let mut workspace = workspace::collect_workspace(files, inventory)?;
    let collected_dependencies = dependencies::collect_dependencies(&mut workspace);
    let workspaces = workspace::collect_workspace_rows(&workspace.manifests, &mut workspace.limits);
    let collected_roots = roots::collect_roots(&workspace);
    let crate_inputs: Vec<RustCrateInput> = workspace
        .prepared
        .into_iter()
        .map(|krate| {
            let roots = collected_roots
                .roots_by_manifest
                .get(&krate.manifest)
                .cloned()
                .unwrap_or_default();
            let targets: Vec<RustCrateTarget> = roots
                .iter()
                .map(|root| RustCrateTarget {
                    path: root.file.clone(),
                })
                .collect();
            let target_roots: Vec<String> = roots.into_iter().map(|root| root.file).collect();
            RustCrateInput {
                manifest: krate.manifest,
                id: krate.id,
                name: krate.package_name,
                directory: krate.directory,
                lib_root: krate.lib_root,
                target_roots,
                targets,
                dep_idents: krate.dep_idents,
            }
        })
        .collect();

    Ok(CargoTree {
        roots: collected_roots.roots,
        crates: collected_roots.crates,
        workspaces,
        dependencies: collected_dependencies.dependencies,
        crate_inputs,
        use_dependencies: collected_dependencies.use_dependencies,
        limits: workspace.limits,
    })
}
