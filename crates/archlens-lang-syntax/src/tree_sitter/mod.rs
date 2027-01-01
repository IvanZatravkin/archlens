//! @feature rust-and-wgsl-analysis
//! Tree-sitter providers for registered grammars.

use std::collections::BTreeSet;

use tree_sitter::{Parser, Query};

use crate::languages::grammar_table;
use archlens_types::EngineSnapshot;
use archlens_types::graph::{Provider, ProviderError, ProviderOutput};
use archlens_types::languages::TreeSitterLanguage;

mod collect;
mod node;
mod normalise;
mod python;

#[cfg(test)]
mod tests;

// @topic syntax-tree-extraction
pub struct TreeSitterProvider {
    language: TreeSitterLanguage,
}

impl TreeSitterProvider {
    pub fn new(language: TreeSitterLanguage) -> Self {
        Self { language }
    }

    /// One parser and compiled query for the language's grammar.
    fn runtime(&self) -> Result<(Parser, Query), ProviderError> {
        let table = grammar_table(self.language);
        let grammar = (table.grammar)();
        let name = self.language.entry().display_name;
        let mut parser = Parser::new();
        parser.set_language(&grammar).map_err(|error| {
            ProviderError::Unavailable(format!(
                "Incompatible {name} tree-sitter grammar ABI: {error}"
            ))
        })?;
        let query = Query::new(&grammar, table.query).map_err(|error| {
            ProviderError::Unavailable(format!(
                "Failed to compile {name} tree-sitter query: {error}"
            ))
        })?;
        Ok((parser, query))
    }
}

impl Provider for TreeSitterProvider {
    fn name(&self) -> &str {
        self.language.entry().id
    }

    fn source_globs(&self) -> Vec<String> {
        self.language.entry().source_globs()
    }

    fn excluded_directories(&self) -> Vec<String> {
        vec!["dist".to_string(), "target".to_string()]
    }

    /// `universeOf`: captured, linked and uncaptured paths with the extension, in any letter case.
    fn sources(&self, snapshot: &EngineSnapshot) -> Vec<String> {
        let extensions = self.language.entry().extensions;
        let excluded = self.excluded_directories();
        let uncaptured = snapshot
            .uncaptured
            .iter()
            .filter(|entry| entry.kind == "file" || entry.reason != "dependency-or-vcs-directory")
            .map(|entry| &entry.path);
        let mut paths: Vec<String> = snapshot
            .files
            .keys()
            .chain(snapshot.links.keys())
            .chain(uncaptured)
            .collect::<BTreeSet<_>>()
            .into_iter()
            .filter(|path| {
                path.rsplit_once('.').is_some_and(|(_, extension)| {
                    extensions
                        .iter()
                        .any(|ext| extension.eq_ignore_ascii_case(ext))
                }) && !excluded.iter().any(|directory| {
                    path.strip_prefix(directory.as_str())
                        .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
                })
            })
            .cloned()
            .collect();
        paths.sort_by(|a, b| archlens_engine::utf16_cmp(a, b));
        paths
    }

    fn collect(&mut self, snapshot: &EngineSnapshot) -> Result<ProviderOutput, ProviderError> {
        let (mut parser, query) = self.runtime()?;
        let universe = self.sources(snapshot);
        let file_facts: Vec<collect::FileFacts> = universe
            .iter()
            .filter_map(|file| {
                let source = snapshot.files.get(file)?;
                Some(collect::collect_file(
                    self.language,
                    &mut parser,
                    &query,
                    file,
                    source,
                ))
            })
            .collect();
        let mut output = normalise::normalise(self.language, file_facts, universe, snapshot);
        output.source_globs = self.source_globs();
        output.excluded_directories = self.excluded_directories();
        Ok(output)
    }
}
