//! TypeScript provider assembly over compiler evidence.

use archlens_tsrs::TsSession;
use archlens_types::{EngineSnapshot, ResolutionLimit};

use self::limits::declaration_and_reference_limits;
use archlens_engine::graph::limits::{excluded_directories, universe_of};
use archlens_types::graph::{
    ClassFact, LimitScope, Provider, ProviderError, ProviderOutput, SourceTreeFacts, ValueQuery,
    ValueRequest,
};
use archlens_types::languages::{COMPILER_PROVIDER as PROVIDER, Language};

mod collect;
mod external_jsx;
mod heritage;
mod imports;
mod limits;
mod literals;
mod names;
mod sites;
mod symbols;

#[cfg(test)]
mod tests;

use self::sites::missing_import;

// @topic ts-compiler-adapter
/// One side's compiler session, lent through a closure so nothing borrowing it escapes.
pub trait LiveSession {
    /// Opens the program on first use. The error is why the compiler could not start.
    fn with_session(&self, run: &mut dyn FnMut(&mut TsSession<'_>)) -> Result<(), String>;

    /// What module resolution could not decide, once the program is open.
    fn resolution_limits(&self) -> Vec<ResolutionLimit>;
}

// @topic ts-compiler-adapter
pub struct TypeScriptProvider<'a> {
    session: &'a dyn LiveSession,
    imports_only: bool,
}

impl<'a> TypeScriptProvider<'a> {
    pub fn new(session: &'a dyn LiveSession) -> Self {
        Self {
            session,
            imports_only: false,
        }
    }

    /// Restricts collection to module resolution, import sites, edges, and their gaps.
    pub fn imports_only(mut self) -> Self {
        self.imports_only = true;
        self
    }
}

impl Provider for TypeScriptProvider<'_> {
    fn name(&self) -> &str {
        PROVIDER
    }

    fn source_globs(&self) -> Vec<String> {
        Language::TypeScript.entry().source_globs()
    }

    fn excluded_directories(&self) -> Vec<String> {
        excluded_directories()
    }

    fn sources(&self, snapshot: &EngineSnapshot) -> Vec<String> {
        universe_of(snapshot, &self.source_globs())
    }

    fn collect(&mut self, snapshot: &EngineSnapshot) -> Result<ProviderOutput, ProviderError> {
        self.collect_with_values(snapshot, &[])
    }

    fn collect_with_values(
        &mut self,
        snapshot: &EngineSnapshot,
        requests: &[ValueRequest],
    ) -> Result<ProviderOutput, ProviderError> {
        let mut output = None;
        self.session
            .with_session(&mut |session| {
                let mut graph = if self.imports_only {
                    collect::collect_imports(session, snapshot)
                } else {
                    let include_intrinsic_jsx = requests
                        .iter()
                        .any(|request| request.query == ValueQuery::IntrinsicJsx);
                    let include_external_jsx = requests
                        .iter()
                        .any(|request| request.query == ValueQuery::ExternalJsx);
                    collect::collect(
                        session,
                        snapshot,
                        include_intrinsic_jsx,
                        include_external_jsx,
                    )
                };
                if !requests.is_empty()
                    && let Ok(graph) = &mut graph
                {
                    crate::ts_evidence::collect_values(session, requests, graph);
                }
                output = Some(graph);
            })
            .map_err(ProviderError::Failed)?;
        let mut output = output
            .ok_or_else(|| ProviderError::Failed("TypeScript session did not run.".to_string()))?
            .map_err(ProviderError::Failed)?;
        output.universe = self.sources(snapshot);
        for limit in self.session.resolution_limits() {
            missing_import(&mut output, limit.file.unwrap_or_default(), limit.detail, 0);
        }
        declaration_and_reference_limits(self.session, snapshot, &mut output)?;
        output.source_globs = self.source_globs();
        output.excluded_directories = self.excluded_directories();
        Ok(output)
    }
}
