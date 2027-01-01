//! Port of `src/report/wgsl-compose.ts`.

mod mappings;
mod rust_strings;
#[cfg(test)]
mod tests;

use archlens_core::glob_set::{GlobSet, RefusedPattern};
use archlens_core::{WgslComposeRule, WgslConfig};
use archlens_lang_wgsl::graph::wgsl::{
    NagaIr, ParsedShader, WGSL_EXCLUDED_DIRECTORIES, WGSL_SOURCE_GLOB, collect_wgsl, parse_ir,
    wgsl_sources,
};
use archlens_types::graph::{Provider, ProviderError, ProviderOutput};
use archlens_types::snapshot::EngineSnapshot;

use mappings::{remap_module, remap_naga_error};
#[cfg(test)]
pub use rust_strings::extract_rust_string_const;
use rust_strings::resolve_preamble;

const UNCOMPOSED_NAGA_HINT: &str =
    "no wgsl.compose rule matched — configure wgsl.compose if shader requires a preamble";

struct PreambleSegment {
    desc: String,
    start_line: u64,
    end_line: u64,
}

struct Preamble {
    text: String,
    lines: u64,
    segments: Vec<PreambleSegment>,
}

/// A compose rule with its shader patterns compiled; the config check has refused unusable ones.
struct Composition {
    shaders: Result<GlobSet, RefusedPattern>,
    rule: WgslComposeRule,
}

impl Composition {
    fn new(rule: WgslComposeRule) -> Self {
        Composition {
            shaders: GlobSet::new(&rule.shaders),
            rule,
        }
    }
}

fn parse_shader(
    snapshot: &EngineSnapshot,
    rules: &[Composition],
    path: &str,
    source: &str,
) -> ParsedShader {
    let applies = |composition: &&Composition| match &composition.shaders {
        Ok(shaders) => shaders.matches(path),
        Err(_) => true,
    };
    let Some(composition) = rules.iter().find(applies) else {
        let mut ir = parse_ir(source);
        if let NagaIr::Err(failure) = &mut ir
            && !failure.error.contains(UNCOMPOSED_NAGA_HINT)
        {
            failure.error = format!("{}; {UNCOMPOSED_NAGA_HINT}", failure.error);
        }
        return ParsedShader::Ir(ir);
    };
    if let Err(refused) = &composition.shaders {
        return ParsedShader::Uncomposable(format!(
            "shader pattern \"{}\" cannot be used: {}",
            refused.pattern, refused.reason
        ));
    }
    let preamble = match resolve_preamble(snapshot, &composition.rule) {
        Ok(preamble) => preamble,
        Err(reason) => return ParsedShader::Uncomposable(reason),
    };
    let mut ir = parse_ir(&format!("{}{source}", preamble.text));
    match &mut ir {
        // Error spans stay offsets into the composed text, as in the TypeScript.
        NagaIr::Err(failure) => failure.error = remap_naga_error(&failure.error, &preamble),
        NagaIr::Ok(module) => remap_module(module, source, preamble.text.len() as u32),
    }
    ParsedShader::Ir(ir)
}

struct ComposedWgslProvider {
    rules: Vec<Composition>,
}

impl Provider for ComposedWgslProvider {
    fn name(&self) -> &str {
        "wgsl"
    }

    fn source_globs(&self) -> Vec<String> {
        vec![WGSL_SOURCE_GLOB.to_owned()]
    }

    fn excluded_directories(&self) -> Vec<String> {
        WGSL_EXCLUDED_DIRECTORIES.map(str::to_owned).to_vec()
    }

    fn sources(&self, snapshot: &EngineSnapshot) -> Vec<String> {
        wgsl_sources(snapshot)
    }

    fn collect(&mut self, snapshot: &EngineSnapshot) -> Result<ProviderOutput, ProviderError> {
        Ok(collect_wgsl(snapshot, |path, source| {
            parse_shader(snapshot, &self.rules, path, source)
        }))
    }
}

// @topic wgsl-shader-analysis
/// `createComposedWgslProvider`.
pub fn composed_wgsl_provider(wgsl_config: Option<&WgslConfig>) -> Box<dyn Provider> {
    Box::new(ComposedWgslProvider {
        rules: wgsl_config
            .and_then(|config| config.compose.clone())
            .unwrap_or_default()
            .into_iter()
            .map(Composition::new)
            .collect(),
    })
}
