//! arch-engine `tree-sitter/python/`: imports and calls resolved from extracted scopes.

use std::collections::HashMap;

use tree_sitter::Node;

use super::node::Source;
use archlens_types::EngineSnapshot;
use archlens_types::ts_types::{EngineEntity, EngineRelation};

mod builtins;
mod calls;
pub(super) mod exports;
mod extract_imports;
mod extract_scopes;
mod imports;
mod roots;

/// What resolution needs from one file, owned so the tree can be dropped.
pub(super) struct Extracted {
    scopes: extract_scopes::Scopes,
    calls: Vec<extract_scopes::Call>,
    imports: Vec<extract_imports::Import>,
}

pub(super) fn extract(root: Node<'_>, source: &Source) -> Extracted {
    extract_scopes::extract(root, source)
}

pub(super) fn resolve(
    files: &[(&str, Option<&Extracted>)],
    entities: &[EngineEntity],
    modules: &HashMap<String, String>,
    snapshot: &EngineSnapshot,
) -> Vec<EngineRelation> {
    let mut by_file: HashMap<&str, Vec<&EngineEntity>> = HashMap::new();
    for entity in entities {
        by_file
            .entry(entity.location.file.as_str())
            .or_default()
            .push(entity);
    }
    let extracted: Vec<(&str, &Extracted)> = files
        .iter()
        .filter_map(|&(file, facts)| Some((file, facts?)))
        .collect();
    let resolver = imports::Resolver::new(&extracted, &by_file, modules, snapshot);
    let (mut relations, bindings) = resolver.resolve_imports(&extracted);
    // File order is entity order: every captured file has its module entity first.
    for &(file, facts) in files {
        calls::resolve_file(
            &resolver,
            file,
            facts,
            bindings.get(file).map(Vec::as_slice),
            by_file.get(file).map_or(&[][..], Vec::as_slice),
            &mut relations,
        );
    }
    relations
}
