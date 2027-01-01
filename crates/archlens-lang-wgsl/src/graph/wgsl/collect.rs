use crate::wgsl::wesl_imports::WeslContext;
use archlens_types::EngineSnapshot;
use archlens_types::graph::{ProviderOutput, WgslFileFact, WgslIrOnly};

use super::ir::ParsedShader;
use super::normalise::normalise;
use super::positions::ir_only;

pub const WGSL_SOURCE_GLOB: &str = "**/*.wgsl";
pub const WGSL_EXCLUDED_DIRECTORIES: [&str; 2] = ["dist", "target"];

/// Whether a path is one the composed provider selects.
fn is_source(path: &str) -> bool {
    path.to_ascii_lowercase().ends_with(".wgsl")
        && !WGSL_EXCLUDED_DIRECTORIES.iter().any(|directory| {
            path.strip_prefix(directory)
                .is_some_and(|rest| rest.starts_with('/'))
        })
}

// @topic wgsl-shader-analysis
/// Every captured or uncaptured shader the provider covers.
pub fn wgsl_sources(snapshot: &EngineSnapshot) -> Vec<String> {
    let uncaptured = snapshot
        .uncaptured
        .iter()
        .filter(|entry| entry.kind != "directory" && entry.reason != "dependency-or-vcs-directory")
        .map(|entry| entry.path.as_str());
    let mut sources: Vec<String> = snapshot
        .files
        .keys()
        .map(String::as_str)
        .chain(uncaptured)
        .filter(|path| is_source(path))
        .map(str::to_owned)
        .collect();
    sources.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    sources.dedup();
    sources
}

// @topic wgsl-shader-analysis
/// The provider's collection: `parse` turns each captured shader into IR, in universe order.
pub fn collect_wgsl(
    snapshot: &EngineSnapshot,
    mut parse: impl FnMut(&str, &str) -> ParsedShader,
) -> ProviderOutput {
    let universe = wgsl_sources(snapshot);
    let mut shaders = WeslContext::new(snapshot);
    let files = universe
        .iter()
        .filter_map(|path| Some((path, snapshot.files.get(path)?)))
        .map(|(path, source)| {
            let mut file = WgslFileFact {
                file_path: path.clone(),
                ..WgslFileFact::default()
            };
            match parse(path, source) {
                ParsedShader::Ir(ir) => {
                    let (imports, limits) = shaders.resolve(path, source);
                    file.imports = Some(imports);
                    file.wesl_limits = Some(limits);
                    let (facts, version) = ir_only(source, ir);
                    file.ir_only = Some(facts);
                    file.helper_equivalence_version = version;
                }
                ParsedShader::Uncomposable(reason) => {
                    file.ir_only = Some(WgslIrOnly {
                        unavailable: "syntax not collected".to_owned(),
                        wesl_compiled: None,
                        functions: Vec::new(),
                        bindings: None,
                        structs: None,
                        entry_points: None,
                        error: Some(reason),
                        message: None,
                        error_spans: None,
                    });
                }
            }
            file
        })
        .collect();
    let mut output = normalise(files, universe);
    output.source_globs = vec![WGSL_SOURCE_GLOB.to_owned()];
    output.excluded_directories = WGSL_EXCLUDED_DIRECTORIES.map(str::to_owned).to_vec();
    output
}
