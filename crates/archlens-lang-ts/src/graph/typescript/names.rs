use std::collections::{HashMap, HashSet};

use archlens_tsrs::TsSession;
use archlens_types::ts_types::{EngineLocation, LegacySymbolRef};
use archlens_types::{NodeId, SyntaxKind};

use super::sites::{location, module_id};

type NameCandidates = Vec<(String, u32, u32)>;

/// The entities a symbol reference can name.
#[derive(Default)]
pub(super) struct Names {
    by_key: HashMap<(String, String), NameCandidates>,
    modules: HashSet<String>,
}

impl Names {
    /// `entityOf`: the candidate at the reference's position, else the first one.
    pub(super) fn entity(&self, file: &str, name: &str, at: Option<(u32, u32)>) -> Option<&str> {
        let candidates = self.by_key.get(&(file.to_string(), name.to_string()))?;
        candidates
            .iter()
            .find(|(_, line, column)| at.is_none_or(|at| at == (*line, *column)))
            .or_else(|| candidates.first())
            .map(|(id, _, _)| id.as_str())
    }

    pub(super) fn module(&self, file: &str) -> Option<String> {
        self.modules.contains(file).then(|| module_id(file))
    }

    pub(super) fn has_module(&self, file: &str) -> bool {
        self.modules.contains(file)
    }

    pub(super) fn module_files(&self) -> Vec<String> {
        self.modules.iter().cloned().collect()
    }

    pub(super) fn add_module(&mut self, file: String) {
        self.modules.insert(file);
    }

    pub(super) fn add_entity(
        &mut self,
        file: String,
        name: String,
        id: String,
        line: u32,
        column: u32,
    ) {
        self.by_key
            .entry((file, name))
            .or_default()
            .push((id, line, column));
    }

    pub(super) fn symbol(&self, symbol: &LegacySymbolRef) -> Option<&str> {
        self.entity(
            &symbol.file_path,
            symbol.qualified_name.as_deref().unwrap_or(&symbol.name),
            Some((symbol.line, symbol.column)),
        )
    }
}

pub(super) type Span = (String, u32, u32, u32, u32);

pub(super) fn span_of(session: &mut TsSession<'_>, node: NodeId) -> Span {
    span_key(session.node_span(node))
}

fn span_key(span: archlens_types::Span) -> Span {
    (
        span.file,
        span.line,
        span.column,
        span.end_line,
        span.end_column,
    )
}

pub(super) fn at_span(span: &Span) -> EngineLocation {
    location(&span.0, span.1, span.2, Some((span.3, span.4)))
}

/// The syntax of the captured modules that the facts below are read from.
#[derive(Default)]
pub(super) struct Syntax {
    calls: Vec<NodeId>,
    classes: Vec<NodeId>,
    imports: HashMap<Span, (&'static str, NodeId)>,
}

impl Syntax {
    pub(super) fn from_module_sites(
        sites: Vec<(archlens_types::Span, &'static str, NodeId)>,
    ) -> Self {
        let mut syntax = Self::default();
        for (span, kind, node) in sites {
            syntax.imports.entry(span_key(span)).or_insert((kind, node));
        }
        syntax
    }

    pub(super) fn collect_calls_and_classes(
        &mut self,
        session: &mut TsSession<'_>,
        files: &[String],
    ) {
        for path in files {
            let Some(file) = session.file_for_path(path) else {
                continue;
            };
            for node in session.ast().collect_preorder(file) {
                match session.read().node_kind(node) {
                    SyntaxKind::CallExpression | SyntaxKind::NewExpression => self.calls.push(node),
                    SyntaxKind::ClassDeclaration | SyntaxKind::ClassExpression => {
                        self.classes.push(node)
                    }
                    _ => {}
                }
            }
        }
    }

    pub(super) fn calls(&self) -> &[NodeId] {
        &self.calls
    }

    pub(super) fn classes(&self) -> &[NodeId] {
        &self.classes
    }

    pub(super) fn imports(&self) -> &HashMap<Span, (&'static str, NodeId)> {
        &self.imports
    }
}

// Independent syntax walk for the imports-only parity tests.
#[cfg(test)]
pub(super) fn syntax_of(session: &mut TsSession<'_>, files: &[String]) -> Syntax {
    let mut syntax = Syntax::default();
    for path in files {
        let Some(file) = session.file_for_path(path) else {
            continue;
        };
        for node in session.ast().collect_preorder(file) {
            let import = match session.read().node_kind(node) {
                SyntaxKind::CallExpression => {
                    syntax.calls.push(node);
                    let dynamic = session
                        .ast()
                        .node_expression(node)
                        .is_some_and(|e| session.read().node_kind(e) == SyntaxKind::ImportKeyword);
                    Some(if dynamic { "dynamic-import" } else { "require" })
                }
                SyntaxKind::NewExpression => {
                    syntax.calls.push(node);
                    None
                }
                SyntaxKind::ClassDeclaration | SyntaxKind::ClassExpression => {
                    syntax.classes.push(node);
                    None
                }
                SyntaxKind::ImportDeclaration => Some("import"),
                SyntaxKind::ExportDeclaration => Some("re-export"),
                SyntaxKind::ImportEqualsDeclaration => Some("require"),
                SyntaxKind::ImportType => Some("type-import"),
                _ => None,
            };
            if let Some(kind) = import {
                let span = span_of(session, node);
                syntax.imports.entry(span).or_insert((kind, node));
            }
        }
    }
    syntax
}
