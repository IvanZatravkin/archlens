//! @feature native-rust-engine-port
//! TypeScript evidence and provider assembly for captured sources.

pub mod graph {
    pub mod typescript;
}
mod require_binding;
pub mod ts_evidence;
mod ts_syntax;

use archlens_engine::graph::limits::snapshot_limits;
use archlens_engine::snapshot::js_cmp;
use archlens_types::languages::is_declaration_file;
use archlens_types::{EngineSnapshot, TsProgramInput};
use ts_evidence::is_ts_provider_input;

pub use ts_evidence::{collect_typescript_evidence, collect_typescript_evidence_compact};

// @topic ts-compiler-adapter
pub fn to_ts_program_input(
    snapshot: &EngineSnapshot,
    tsconfig: Option<String>,
    review: bool,
) -> TsProgramInput {
    // The roots arch-engine gives its program, in its order, which decides between two
    // declarations of one global: the sources, then in a review the declaration files. The
    // configuration's own file list is not among them.
    let mut roots: Vec<String> = snapshot
        .files
        .keys()
        .filter(|path| is_ts_provider_input(path))
        .filter(|path| review || !is_declaration_file(path))
        .cloned()
        .collect();
    roots.sort_by(|a, b| {
        is_declaration_file(a)
            .cmp(&is_declaration_file(b))
            .then_with(|| js_cmp(a, b))
    });
    // Every captured file, so that an import of a shader or a text file finds its target.
    TsProgramInput {
        files: snapshot.files.clone(),
        links: snapshot.links.clone(),
        uncaptured: snapshot.uncaptured.clone(),
        omitted: snapshot_limits(snapshot)
            .filter(|entry| entry.kind == "file")
            .map(|entry| entry.path.clone())
            .collect(),
        inventory: snapshot.inventory.clone(),
        tsconfig,
        review,
        require_valid_config: false,
        source_roots: Some(roots),
        base_url_override: None,
    }
}
