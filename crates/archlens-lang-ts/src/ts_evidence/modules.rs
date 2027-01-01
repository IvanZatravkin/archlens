use std::collections::HashSet;

use crate::require_binding::shadowed_loaders;
use archlens_tsrs::TsSession;
use archlens_types::ts_types::ModuleObservation;
use archlens_types::{ModuleTarget, ModuleTargetState, NodeId, Span, SyntaxKind};

use super::index::{DeclIndex, OwnerScope};
use super::loaders::{LoaderSites, loader_sites, served_literal};
use super::paths::key_file_start;

// ---------------------------------------------------------------------------
// Phase 5: Module sites & shadowed `require` tracking (`modules.js`)
// ---------------------------------------------------------------------------

pub(crate) type ModuleSyntax = Vec<(Span, &'static str, NodeId)>;

pub(super) struct ModuleResult {
    observations: Vec<ModuleObservation>,
    shadowed_requires: HashSet<String>,
    syntax_sites: ModuleSyntax,
}

impl ModuleResult {
    pub(super) fn observations(&self) -> &[ModuleObservation] {
        &self.observations
    }

    pub(super) fn is_shadowed(&self, key: &str) -> bool {
        self.shadowed_requires.contains(key)
    }

    pub(super) fn into_parts(self) -> (Vec<ModuleObservation>, HashSet<String>, ModuleSyntax) {
        (self.observations, self.shadowed_requires, self.syntax_sites)
    }
}

pub(super) fn collect_modules(
    session: &mut TsSession<'_>,
    index: &DeclIndex,
    query: bool,
) -> Result<ModuleResult, String> {
    let mut observations = Vec::new();
    let mut shadowed_requires = HashSet::new();
    let mut syntax_sites = Vec::new();
    let shadowed = shadowed_loaders(session, index.nodes())?;
    // Both query projections need runtime sites. Replay keeps the compiler comparison's
    // original require classification, including its assumption about the base directory.
    let loads = if query {
        loader_sites(session, index)?
    } else {
        LoaderSites::default()
    };

    for &node in index.nodes() {
        let nk = session.read().node_kind(node);
        let mut base = None;
        let (kind, argument, type_only): (&str, Option<NodeId>, bool) = match nk {
            _ if loads.contains_key(&node) => {
                let (kind, argument, url) = loads[&node];
                base = url;
                (kind, Some(argument), false)
            }
            SyntaxKind::ImportDeclaration => {
                let spec = session.ast().node_import_export_specifier(node);
                ("import", spec, import_is_type_only(session, node))
            }
            SyntaxKind::ExportDeclaration => {
                let Some(spec) = session.ast().node_import_export_specifier(node) else {
                    continue;
                };
                ("re-export", Some(spec), export_is_type_only(session, node))
            }
            SyntaxKind::CallExpression => {
                let Some(operand) = session.ast().node_expression(node) else {
                    continue;
                };
                let opk = session.read().node_kind(operand);
                if opk == SyntaxKind::ImportKeyword {
                    let mut arg = session.ast().node_call_arguments(node).first().copied();
                    if query
                        && let Some(value) = arg
                        && session.read().node_kind(value) == SyntaxKind::Identifier
                    {
                        arg = served_literal(session, value)?.or(arg);
                    }
                    ("dynamic-import", arg, false)
                } else if opk == SyntaxKind::Identifier
                    && session.read().node_literal_text(operand).as_deref() == Some("require")
                {
                    if shadowed.contains(&operand) {
                        let span = session.node_span(node);
                        shadowed_requires.insert(key_file_start(&span.file, span.start));
                        continue;
                    }
                    let arg = session.ast().node_call_arguments(node).first().copied();
                    ("require", arg, false)
                } else {
                    continue;
                }
            }
            SyntaxKind::ImportEqualsDeclaration => {
                let Some(spec) = session.ast().node_import_export_specifier(node) else {
                    continue;
                };
                (
                    "require",
                    Some(spec),
                    session.read().node_is_type_only(node),
                )
            }
            SyntaxKind::ImportType => {
                let arg = session.ast().node_import_export_specifier(node);
                ("type-import", arg, true)
            }
            _ => continue,
        };

        let span = session.node_span(node);
        if query {
            syntax_sites.push((span.clone(), kind, node));
        }
        let (specifier, target) = resolve(session, node, argument, &span.file, base);
        let obs_kind = if type_only {
            "type-import"
        } else if kind == "re-export" {
            "reexport"
        } else {
            "import"
        };
        let owner = index.owner_of(session, node, OwnerScope::Module);
        let runtime = if type_only && inline_types(session, node) {
            session.verbatim_module_syntax(&span.file)
        } else {
            Some(!type_only)
        };
        observations.push(ModuleObservation {
            kind: obs_kind.to_string(),
            runtime,
            span,
            owner,
            specifier,
            text: session.read().node_text(node),
            fingerprint: session.node_semantic_fingerprint(node),
            target,
        });
    }

    Ok(ModuleResult {
        observations,
        shadowed_requires,
        syntax_sites,
    })
}

fn resolve(
    session: &TsSession<'_>,
    node: NodeId,
    argument: Option<NodeId>,
    file: &str,
    base: Option<NodeId>,
) -> (Option<String>, ModuleTarget) {
    if let Some(literal) =
        argument.filter(|&a| session.read().node_kind(a).is_string_literal_like())
    {
        let spec = session.read().node_literal_text(literal);
        let target = if let Some(url) = base {
            // A miss must not fall back to an emitted asset beside the caller.
            session
                .read()
                .node_literal_text(url)
                .and_then(|base| session.loader_target(file, &base, spec.as_deref()?))
                .unwrap_or_else(|| unresolved(ModuleTargetState::Dynamic, "unresolved loader URL"))
        } else if session.read().node_kind(node) == SyntaxKind::NewExpression
            && spec.as_deref().is_some_and(|s| s.starts_with('/'))
        {
            unresolved(ModuleTargetState::LocalMissing, "browser worker")
        } else {
            let target = session.resolution_of(literal);
            // A string held in a const has no enclosing loader at the literal.
            if target.state == ModuleTargetState::LocalMissing
                && session.read().node_kind(node) == SyntaxKind::NewExpression
                && let Some(hit) = spec
                    .as_deref()
                    .and_then(|s| session.loader_target(file, "./", s))
            {
                return (spec, hit);
            }
            target
        };
        return (spec, target);
    }
    let reason = if argument == Some(node) {
        "unresolved runtime loader"
    } else {
        "non-literal module specifier"
    };
    (
        argument.map(|a| session.read().node_text(a)),
        unresolved(ModuleTargetState::Dynamic, reason),
    )
}

fn unresolved(state: ModuleTargetState, reason: &str) -> ModuleTarget {
    ModuleTarget {
        state,
        file: None,
        reason: Some(reason.to_string()),
        candidates: None,
    }
}

// Among sites naming only types, only inline modifiers leave a declaration to emit.
fn inline_types(session: &mut TsSession<'_>, node: NodeId) -> bool {
    match session.read().node_kind(node) {
        SyntaxKind::ImportDeclaration => {
            matches!(session.ast().node_import_clause(node), Some((_, _, false)))
        }
        SyntaxKind::ExportDeclaration => !session.read().node_is_type_only(node),
        _ => false,
    }
}

fn import_is_type_only(session: &mut TsSession<'_>, node: NodeId) -> bool {
    let Some((name, named, clause_type_only)) = session.ast().node_import_clause(node) else {
        return false;
    };
    if clause_type_only {
        return true;
    }
    if name.is_none()
        && let Some(named) = named
        && session.read().node_kind(named) == SyntaxKind::NamedImports
    {
        let elems = session.ast().node_named_exports_or_imports(named);
        return !elems.is_empty() && elems.iter().all(|&e| session.read().node_is_type_only(e));
    }
    false
}

fn export_is_type_only(session: &mut TsSession<'_>, node: NodeId) -> bool {
    if session.read().node_is_type_only(node) {
        return true;
    }
    let Some(clause) = session.ast().node_export_clause(node) else {
        return false;
    };
    if session.read().node_kind(clause) != SyntaxKind::NamedExports {
        return false;
    }
    let elems = session.ast().node_named_exports_or_imports(clause);
    !elems.is_empty() && elems.iter().all(|&e| session.read().node_is_type_only(e))
}
