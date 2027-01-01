use archlens_tsrs::TsSession;
use archlens_types::{EngineSnapshot, NodeId, Span, SyntaxKind};
use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::Value;

use archlens_engine::posix_path::{basename, dirname};
use archlens_types::ts_types::{LegacyEvidencePos, LegacySymbolRef};

use super::index::DeclIndex;
use super::paths::installed_path;
use super::syntax::{declaration_kind, name_of, qualified_name, top_level};

pub(super) fn source_kind_of(kind: &str) -> &str {
    if matches!(kind, "method" | "constructor" | "property") {
        "member"
    } else {
        kind
    }
}

pub(super) fn legacy_pos(span: &Span) -> LegacyEvidencePos {
    LegacyEvidencePos {
        file_path: span.file.clone(),
        line: span.line,
        column: span.column,
        end_line: Some(span.end_line),
        end_column: Some(span.end_column),
    }
}

enum ExternalPath {
    Internal,
    External(String),
    Unknown,
}

fn external_path_of(
    session: &mut TsSession<'_>,
    snapshot: &EngineSnapshot,
    _index: &DeclIndex,
    node: NodeId,
    _file: &str,
) -> ExternalPath {
    let Some(source) = session.ast().node_file(node) else {
        return ExternalPath::Unknown;
    };
    let ext = if session.is_library_file(source) {
        let base = basename(&session.file_path(source)).to_string();
        ExternalPath::External(format!("typescript/lib/{base}"))
    } else {
        let raw_path = session.file_path(source);
        let logical = snapshot
            .links
            .get(&raw_path)
            .map(|s| s.as_str())
            .unwrap_or(&raw_path);
        if let Some(inst) = installed_path(logical) {
            ExternalPath::External(inst.to_string())
        } else if session.is_external_library_file(source) {
            let mut dir = dirname(&raw_path).to_string();
            let mut found = ExternalPath::Unknown;
            loop {
                let manifest = if dir == "." || dir == "/" {
                    "package.json".to_string()
                } else {
                    format!("{dir}/package.json")
                };
                if let Some(text) = snapshot.files.get(&manifest) {
                    if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(text)
                        && let Some(Value::String(name)) = map.get("name")
                        && !name.is_empty()
                    {
                        let rel = if dir == "." || dir == "/" {
                            raw_path.as_str()
                        } else {
                            raw_path
                                .strip_prefix(&dir)
                                .and_then(|s| s.strip_prefix('/'))
                                .unwrap_or(raw_path.as_str())
                        };
                        found = ExternalPath::External(format!("{name}/{rel}"));
                    }
                    break;
                }
                if dir == "." || dir == "/" {
                    break;
                }
                dir = dirname(&dir).to_string();
            }
            found
        } else {
            ExternalPath::Internal
        }
    };
    if matches!(ext, ExternalPath::External(_)) {
        return ext;
    }
    let mut current = session.ast().node_parent(node);
    while let Some(cur) = current {
        let ck = session.read().node_kind(cur);
        if ck == SyntaxKind::SourceFile {
            break;
        }
        if ck == SyntaxKind::ModuleDeclaration
            && let Some(name_node) = session.ast().node_declaration_name(cur)
            && session.read().node_kind(name_node) == SyntaxKind::StringLiteral
            && let Some(mod_name) = session.read().node_literal_text(name_node)
            && !mod_name.starts_with('.')
            && !mod_name.starts_with('/')
        {
            let file_path = session.file_path(source);
            return ExternalPath::External(format!("{mod_name}/{file_path}"));
        }
        current = session.ast().node_parent(cur);
    }
    ext
}

pub(super) fn legacy_reference(
    session: &mut TsSession<'_>,
    snapshot: &EngineSnapshot,
    index: &DeclIndex,
    cache: &mut FxHashMap<NodeId, Option<(LegacySymbolRef, bool)>>,
    node: NodeId,
) -> Option<(LegacySymbolRef, bool)> {
    if let Some(cached) = cache.get(&node) {
        return cached.clone();
    }
    let nk = session.read().node_kind(node);
    let idx_ref = index.declaration_at(node);
    let raw_kind = idx_ref
        .map(|r| r.kind.as_str())
        .or_else(|| declaration_kind(session, node));
    let legacy_kind: Option<&str> = if raw_kind
        .is_some_and(|k| matches!(k, "constructor" | "method" | "property"))
        || nk == SyntaxKind::EnumMember
    {
        Some("member")
    } else {
        raw_kind
    };
    if legacy_kind.is_none()
        && !matches!(
            nk,
            SyntaxKind::BindingElement
                | SyntaxKind::Parameter
                | SyntaxKind::TypeParameter
                | SyntaxKind::PropertyAssignment
        )
    {
        cache.insert(node, None);
        return None;
    }
    let name = idx_ref
        .map(|r| r.name.clone())
        .or_else(|| name_of(session, node))
        .unwrap_or_else(|| "default".to_string());
    let qualified = idx_ref
        .map(|r| r.qualified_name.clone())
        .unwrap_or_else(|| qualified_name(session, node, &name));
    let span = session.node_span(node);
    let (file_path, is_external) =
        match external_path_of(session, snapshot, index, node, &span.file) {
            ExternalPath::Unknown => {
                cache.insert(node, None);
                return None;
            }
            ExternalPath::External(p) => (p, true),
            ExternalPath::Internal => (span.file.clone(), false),
        };
    let sym_ref = LegacySymbolRef {
        file_path,
        kind: legacy_kind.map(|s| s.to_string()),
        qualified_name: (qualified != name).then_some(qualified),
        name,
        line: span.line,
        column: span.column,
        end_line: Some(span.end_line),
        end_column: Some(span.end_column),
    };
    let result = Some((sym_ref, is_external));
    cache.insert(node, result.clone());
    result
}

pub(super) fn legacy_source(
    session: &mut TsSession<'_>,
    snapshot: &EngineSnapshot,
    index: &DeclIndex,
    owners: &FxHashSet<NodeId>,
    cache: &mut FxHashMap<NodeId, Option<(LegacySymbolRef, bool)>>,
    node: NodeId,
    file_path: &str,
) -> LegacySymbolRef {
    let mut current = session.ast().node_parent(node);
    while let Some(cur) = current {
        let ck = session.read().node_kind(cur);
        if ck == SyntaxKind::SourceFile {
            break;
        }
        if ck == SyntaxKind::VariableDeclaration
            && let Some(name_node) = session.ast().node_declaration_name(cur)
            && session.read().node_kind(name_node) != SyntaxKind::Identifier
            && top_level(session, cur)
        {
            let span = session.node_span(cur);
            return LegacySymbolRef {
                file_path: span.file,
                kind: Some("variable".to_string()),
                name: session.read().node_text(name_node),
                qualified_name: None,
                line: span.line,
                column: span.column,
                end_line: Some(span.end_line),
                end_column: Some(span.end_column),
            };
        }
        let is_enum_member_owner = ck == SyntaxKind::EnumMember
            && session
                .ast()
                .node_parent(cur)
                .is_some_and(|p| owners.contains(&p));
        if !owners.contains(&cur) && !is_enum_member_owner {
            current = session.ast().node_parent(cur);
            continue;
        }
        if let Some((owner_ref, _)) = legacy_reference(session, snapshot, index, cache, cur) {
            return owner_ref;
        }
        current = session.ast().node_parent(cur);
    }
    LegacySymbolRef {
        file_path: file_path.to_string(),
        kind: Some("module".to_string()),
        name: "<module>".to_string(),
        qualified_name: None,
        line: 1,
        column: 1,
        end_line: None,
        end_column: None,
    }
}
