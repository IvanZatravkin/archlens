//! What `openEngine` makes of a provider that cannot answer, and the provider a host registers
//! for a language it could not start: its sources still count, so queries over them answer
//! `not-collected`, never zero.

use archlens_types::EngineSnapshot;

use super::limits::{excluded_directories, limit, universe_of};
use archlens_types::graph::{Provider, ProviderError, ProviderOutput, ValueRequest};
use archlens_types::languages::language_registry;

// @topic query-engine-evaluation
pub struct UnavailableProvider {
    name: String,
    reason: String,
}

impl UnavailableProvider {
    pub fn new(name: impl Into<String>, reason: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            reason: reason.into(),
        }
    }
}

impl Provider for UnavailableProvider {
    fn name(&self) -> &str {
        &self.name
    }

    fn source_globs(&self) -> Vec<String> {
        language_registry()
            .iter()
            .find(|entry| entry.id == self.name)
            .map(|entry| entry.source_globs())
            .unwrap_or_default()
    }

    fn excluded_directories(&self) -> Vec<String> {
        excluded_directories()
    }

    fn sources(&self, snapshot: &EngineSnapshot) -> Vec<String> {
        universe_of(snapshot, &self.source_globs())
    }

    fn collect(&mut self, _snapshot: &EngineSnapshot) -> Result<ProviderOutput, ProviderError> {
        Err(ProviderError::Unavailable(self.reason.clone()))
    }
}

// @topic query-engine-evaluation
/// One provider's part of the engine. A failed collection leaves every family uncollected and
/// records why, so no query over its sources reads as empty.
pub fn collect_output(provider: &mut dyn Provider, snapshot: &EngineSnapshot) -> ProviderOutput {
    collect_output_with_values(provider, snapshot, &[])
}

// @topic query-engine-evaluation
pub fn collect_output_with_values(
    provider: &mut dyn Provider,
    snapshot: &EngineSnapshot,
    requests: &[ValueRequest],
) -> ProviderOutput {
    let mut output = provider
        .collect_with_values(snapshot, requests)
        .unwrap_or_else(|error| {
            let kind = match error {
                ProviderError::Unavailable(_) => "not-collected",
                ProviderError::Failed(_) => "parse-error",
            };
            ProviderOutput {
                provider: provider.name().into(),
                limits: vec![limit(provider.name(), kind, error.to_string())],
                universe: provider.sources(snapshot),
                ..ProviderOutput::default()
            }
        });
    output.source_globs = provider.source_globs();
    output.excluded_directories = provider.excluded_directories();
    output
}
