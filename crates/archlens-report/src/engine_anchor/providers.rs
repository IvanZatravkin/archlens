use std::collections::HashSet;

use crate::engine_access::{EnabledParsers, ReportCheckOptions, is_source_file};
use crate::ts_scope::ReportCompiler;
use crate::wgsl_compose::composed_wgsl_provider;
use archlens_core::WgslConfig;
use archlens_engine::graph::unavailable::{
    UnavailableProvider, collect_output, collect_output_with_values,
};
use archlens_lang_rust::graph::rust::RustProvider;
use archlens_lang_syntax::tree_sitter::TreeSitterProvider;
use archlens_lang_yaml::graph::yaml::YamlProvider;
use archlens_report_model::records::FlowSide;
use archlens_types::EngineSnapshot;
use archlens_types::graph::{Provider, ProviderError, ProviderOutput};
use archlens_types::languages::{
    COMPILER_PROVIDER, Collector, language_for_path, language_registry,
};

// @topic query-engine-evaluation
pub fn code_outputs(
    captured_wgsl_config: Option<&WgslConfig>,
    compiler: &ReportCompiler<'_>,
    options: Option<&ReportCheckOptions>,
) -> Vec<ProviderOutput> {
    code_outputs_inner(None, captured_wgsl_config, compiler, options)
}

pub(crate) fn code_outputs_for_side(
    side: FlowSide,
    captured_wgsl_config: Option<&WgslConfig>,
    compiler: &ReportCompiler<'_>,
    options: Option<&ReportCheckOptions>,
) -> Vec<ProviderOutput> {
    code_outputs_inner(Some(side), captured_wgsl_config, compiler, options)
}

fn code_outputs_inner(
    side: Option<FlowSide>,
    captured_wgsl_config: Option<&WgslConfig>,
    compiler: &ReportCompiler<'_>,
    options: Option<&ReportCheckOptions>,
) -> Vec<ProviderOutput> {
    let snapshot = compiler.files;
    let paths: Vec<&str> = snapshot
        .files
        .keys()
        .map(String::as_str)
        .chain(snapshot.uncaptured.iter().map(|entry| entry.path.as_str()))
        .collect();
    let present: HashSet<_> = paths
        .iter()
        .filter_map(|path| language_for_path(path))
        .map(|entry| entry.language)
        .collect();
    let parsers = options.map(|o| &o.parsers);
    let unavailable = |id: &str, reason: String| -> Box<dyn Provider> {
        Box::new(UnavailableProvider::new(id, reason))
    };
    let mut providers: Vec<Box<dyn Provider + '_>> = Vec::new();
    let mut rust_slot = None;
    for entry in language_registry() {
        if !present.contains(&entry.language) {
            continue;
        }
        let name = entry.display_name;
        match entry.collector {
            Collector::TypeScript => {
                if paths.iter().any(|path| is_source_file(path)) {
                    providers.extend(compiler.provider());
                }
            }
            Collector::Rust if parsers.is_some_and(|p| p.rust) => {
                rust_slot = Some(providers.len());
            }
            Collector::Rust => providers.push(unavailable(
                entry.id,
                "Rust files exist but tree-sitter-rust parser was not initialized".to_string(),
            )),
            Collector::Wgsl => providers.push(if parsers.is_some_and(|p| p.wgsl) {
                composed_wgsl_provider(
                    options
                        .and_then(|o| o.wgsl_config.as_ref())
                        .or(captured_wgsl_config),
                )
            } else {
                unavailable(
                    entry.id,
                    "WGSL files exist but Naga IR parser was not initialized".to_string(),
                )
            }),
            Collector::Yaml => providers.push(Box::new(YamlProvider::new())),
            Collector::TreeSitter => {
                let not_loaded =
                    || format!("{name} files exist but the {name} grammar was not loaded");
                let reason = parsers.and_then(|p| p.unavailable.get(entry.id));
                let loaded = parsers.is_some_and(|p| p.tree_sitter.contains(entry.id));
                providers.push(match (reason, entry.tree_sitter) {
                    (Some(reason), _) if !reason.is_empty() => {
                        unavailable(entry.id, reason.clone())
                    }
                    (None, Some(language)) if loaded => Box::new(TreeSitterProvider::new(language)),
                    _ => unavailable(entry.id, not_loaded()),
                });
            }
            Collector::None => providers.push(unavailable(
                entry.id,
                format!("{name} files exist but no grammar is installed"),
            )),
        }
    }
    let values = options.map(|o| o.values.as_slice()).unwrap_or_default();
    let mut collect_others = || {
        providers
            .iter_mut()
            .map(|provider| {
                if side == Some(FlowSide::Head)
                    && provider.name() == COMPILER_PROVIDER
                    && compiler.is_full_session()
                    && values.is_empty()
                    && let Some(cache) =
                        options.and_then(|options| options.ts_provider_cache.as_ref())
                {
                    cache(snapshot, &mut || {
                        collect_output_with_values(provider.as_mut(), snapshot, values)
                    })
                } else {
                    collect_output_with_values(provider.as_mut(), snapshot, values)
                }
            })
            .collect::<Vec<_>>()
    };
    let Some(slot) = rust_slot else {
        return collect_others();
    };
    // The compiler stays on this thread. Rust only needs the immutable snapshot.
    let rust = || collect_output_with_values(&mut RustProvider::new(), snapshot, values);
    std::thread::scope(|scope| {
        let worker = std::thread::Builder::new().spawn_scoped(scope, rust);
        let mut outputs = collect_others();
        let output = match worker {
            Ok(handle) => handle
                .join()
                .unwrap_or_else(|panic| std::panic::resume_unwind(panic)),
            Err(_) => rust(),
        };
        outputs.insert(slot, output);
        outputs
    })
}

// @topic rust-cargo-analysis
pub fn rust_modules_output(
    snapshot: &EngineSnapshot,
    paths: &[String],
    parsers: &EnabledParsers,
) -> Vec<ProviderOutput> {
    let mut provider: Box<dyn Provider + '_> = if parsers.rust {
        Box::new(RustModulesProvider { paths })
    } else {
        Box::new(UnavailableProvider::new(
            "rust",
            "Rust files exist but tree-sitter-rust parser was not initialized",
        ))
    };
    vec![collect_output(provider.as_mut(), snapshot)]
}

struct RustModulesProvider<'a> {
    paths: &'a [String],
}

impl Provider for RustModulesProvider<'_> {
    fn name(&self) -> &str {
        "rust"
    }

    fn source_globs(&self) -> Vec<String> {
        RustProvider::new().source_globs()
    }

    fn excluded_directories(&self) -> Vec<String> {
        RustProvider::new().excluded_directories()
    }

    fn sources(&self, snapshot: &EngineSnapshot) -> Vec<String> {
        RustProvider::new().sources(snapshot)
    }

    fn collect(&mut self, snapshot: &EngineSnapshot) -> Result<ProviderOutput, ProviderError> {
        RustProvider::new().collect_targeted_modules(snapshot, self.paths)
    }
}
