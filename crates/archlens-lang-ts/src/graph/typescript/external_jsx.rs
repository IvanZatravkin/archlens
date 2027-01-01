//! Propagates classified external imports to unresolved JSX sites without `node_modules`.

use std::collections::{BTreeMap, HashMap};

use archlens_tsrs::{TsSession, is_node_builtin};
use archlens_types::ts_types::EngineLocation;
use archlens_types::{NodeId, SyntaxKind};
use serde_json::Value;

use super::ProviderOutput;
use crate::require_binding::binding_key;
use crate::ts_syntax::find_ancestor;

type LocalSpan = (u32, u32, u32, u32);
type FileImports = HashMap<LocalSpan, ExternalImport>;

struct ExternalImport {
    specifier: String,
    package_name: String,
}

struct SiteRef<'a> {
    entity_idx: usize,
    file: &'a str,
    span: LocalSpan,
}

struct PendingSite {
    rel_idx: usize,
    entity_idx: usize,
    span: LocalSpan,
}

fn local_span(loc: &EngineLocation) -> Option<LocalSpan> {
    Some((loc.line, loc.column, loc.end_line?, loc.end_column?))
}

fn external_import_map(output: &ProviderOutput) -> HashMap<String, FileImports> {
    let mut map: HashMap<String, FileImports> = HashMap::new();
    for rel in &output.relations {
        if rel.kind != "imports" || rel.external != Some(true) {
            continue;
        }
        if rel
            .site
            .as_deref()
            .is_some_and(|site| output.uncertain_import_sites.contains_key(site))
        {
            continue;
        }
        let Some(attrs) = rel.attrs.as_ref().and_then(Value::as_object) else {
            continue;
        };
        if attrs.get("typeOnly").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        let Some(specifier) = attrs
            .get("specifier")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && !is_node_builtin(s))
        else {
            continue;
        };
        let Some(package_name) = attrs
            .get("packageName")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let Some(span) = local_span(&rel.location) else {
            continue;
        };
        map.entry(rel.location.file.clone()).or_default().insert(
            span,
            ExternalImport {
                specifier: specifier.to_string(),
                package_name: package_name.to_string(),
            },
        );
    }
    map
}

fn jsx_tag_root(session: &mut TsSession<'_>, tag: NodeId) -> Option<(NodeId, Vec<String>)> {
    let mut cur = tag;
    let mut members = Vec::new();
    loop {
        match session.read().node_kind(cur) {
            SyntaxKind::Identifier => {
                members.reverse();
                return Some((cur, members));
            }
            SyntaxKind::PropertyAccessExpression => {
                let name = session.ast().node_property_access_name(cur)?;
                members.push(session.read().node_text(name));
                cur = session.ast().node_expression(cur)?;
            }
            _ => return None,
        }
    }
}

fn import_binding(
    session: &mut TsSession<'_>,
    decl: NodeId,
    members: &[String],
) -> Option<(NodeId, Option<String>)> {
    match session.read().node_kind(decl) {
        SyntaxKind::ImportSpecifier => {
            if session.read().node_is_type_only(decl) {
                return None;
            }
            let name = binding_key(session, decl)?;
            let parent = find_ancestor(session, decl, |s, n| {
                s.read().node_kind(n) == SyntaxKind::ImportDeclaration
            })?;
            let exported = if name == "default" {
                None
            } else if members.is_empty() {
                Some(name)
            } else {
                Some(format!("{name}.{}", members.join(".")))
            };
            Some((parent, exported))
        }
        SyntaxKind::ImportClause => {
            if session.read().node_is_type_only(decl) {
                return None;
            }
            let parent = session.ast().node_parent(decl)?;
            (session.read().node_kind(parent) == SyntaxKind::ImportDeclaration)
                .then_some((parent, None))
        }
        SyntaxKind::NamespaceImport => {
            let parent = find_ancestor(session, decl, |s, n| {
                s.read().node_kind(n) == SyntaxKind::ImportDeclaration
            })?;
            Some((parent, (!members.is_empty()).then(|| members.join("."))))
        }
        SyntaxKind::ImportEqualsDeclaration => {
            if session.read().node_is_type_only(decl) {
                return None;
            }
            Some((decl, (!members.is_empty()).then(|| members.join("."))))
        }
        _ => None,
    }
}

fn resolve_external_jsx_import<'a>(
    session: &mut TsSession<'_>,
    tag: NodeId,
    imports: &'a FileImports,
) -> Option<(&'a ExternalImport, Option<String>)> {
    let (root, members) = jsx_tag_root(session, tag)?;
    let sym = session.symbols().symbol_at_location(root)?;
    let decls = session.symbols().symbol_declarations(sym);
    let mut found: Option<(NodeId, Option<String>)> = None;
    for decl in decls {
        let binding = import_binding(session, decl?, &members)?;
        if let Some((prev, _)) = &found
            && *prev != binding.0
        {
            return None;
        }
        found = Some(binding);
    }
    let (import_decl, exported) = found?;
    let span = session.node_span(import_decl);
    let ext = imports.get(&(span.line, span.column, span.end_line, span.end_column))?;
    Some((ext, exported))
}

fn pending_by_file(
    output: &ProviderOutput,
    imports: &HashMap<String, FileImports>,
) -> BTreeMap<String, Vec<PendingSite>> {
    let sites: HashMap<&str, SiteRef<'_>> = output
        .entities
        .iter()
        .enumerate()
        .filter(|(_, e)| e.kind == "site" && e.subkind.as_deref() == Some("jsx"))
        .filter_map(|(entity_idx, e)| {
            Some((
                e.id.as_str(),
                SiteRef {
                    entity_idx,
                    file: &e.location.file,
                    span: local_span(&e.location)?,
                },
            ))
        })
        .collect();
    let mut by_file: BTreeMap<String, Vec<PendingSite>> = BTreeMap::new();
    for (rel_idx, rel) in output.relations.iter().enumerate() {
        if rel.kind != "jsx" || rel.external == Some(true) || rel.to.is_some() || rel.resolved {
            continue;
        }
        let Some(site) = sites.get(rel.from.as_str()) else {
            continue;
        };
        if imports.contains_key(site.file) {
            by_file
                .entry(site.file.to_string())
                .or_default()
                .push(PendingSite {
                    rel_idx,
                    entity_idx: site.entity_idx,
                    span: site.span,
                });
        }
    }
    by_file
}

/// Propagates classified external imports to unresolved JSX sites when `node_modules` is absent.
pub(super) fn external_jsx_from_imports(session: &mut TsSession<'_>, output: &mut ProviderOutput) {
    let imports = external_import_map(output);
    if imports.is_empty() {
        return;
    }
    for (file, entries) in pending_by_file(output, &imports) {
        let Some(file_id) = session.file_for_path(&file) else {
            continue;
        };
        let file_imports = &imports[&file];
        let mut tags: HashMap<LocalSpan, NodeId> = HashMap::new();
        for node in session.ast().collect_preorder(file_id) {
            if matches!(
                session.read().node_kind(node),
                SyntaxKind::JsxOpeningElement | SyntaxKind::JsxSelfClosingElement
            ) && let Some(tag) = session.ast().node_jsx_tag_name(node)
            {
                let sp = session.node_span(node);
                tags.insert((sp.line, sp.column, sp.end_line, sp.end_column), tag);
            }
        }
        for pending in entries {
            let Some(&tag) = tags.get(&pending.span) else {
                continue;
            };
            let Some((ext, imported)) = resolve_external_jsx_import(session, tag, file_imports)
            else {
                continue;
            };
            let operand = output.entities[pending.entity_idx]
                .text
                .clone()
                .unwrap_or_default();
            let Some(target_name) = imported
                .or_else(|| (!operand.is_empty() && operand != "default").then_some(operand))
            else {
                continue;
            };
            let edge = &mut output.relations[pending.rel_idx];
            edge.external = Some(true);
            edge.to_text = Some(format!("{}#{target_name}", ext.specifier));
            if let Some(Value::Object(attrs)) = &mut edge.attrs {
                attrs.insert("targetName".into(), target_name.into());
                attrs.insert("specifier".into(), ext.specifier.clone().into());
                attrs.insert("packageName".into(), ext.package_name.clone().into());
            }
            if let Some(Value::Object(attrs)) = &mut output.entities[pending.entity_idx].attrs {
                attrs.insert("external".into(), true.into());
            }
        }
    }
}
