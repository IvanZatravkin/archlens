use archlens_tsrs::TsSession;
use archlens_types::{NodeId, SyntaxKind};
use rustc_hash::FxHashSet;

/// Pure-Rust equivalent of `format.js` elision regex (no lookahead needed):
/// `/(?:[:|&=]\s*|\bmore\s*)\.\.\.(?=\s*[,;|&)>\]}]|$)|\.\.\.\s+\d+\s+more\b/`
pub(super) fn is_elided_signature(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while i + 3 <= bytes.len() {
        if bytes[i..].starts_with(b"...") {
            // Pattern 2: `...\s+\d+\s+more\b`
            let mut j = i + 3;
            let ws1 = j;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j > ws1 {
                let d_start = j;
                while j < bytes.len() && bytes[j].is_ascii_digit() {
                    j += 1;
                }
                if j > d_start {
                    let ws2 = j;
                    while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                        j += 1;
                    }
                    if j > ws2
                        && bytes[j..].starts_with(b"more")
                        && !bytes
                            .get(j + 4)
                            .is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_')
                    {
                        return true;
                    }
                }
            }

            // Pattern 1: `(?:[:|&=]\s*|\bmore\s*)\.\.\.(?=\s*[,;|&)>\]}]|$)`
            let mut a = i + 3;
            while a < bytes.len() && bytes[a].is_ascii_whitespace() {
                a += 1;
            }
            let after_ok = a == bytes.len()
                || matches!(
                    bytes[a],
                    b',' | b';' | b'|' | b'&' | b')' | b'>' | b']' | b'}'
                );
            if after_ok {
                let mut b = i;
                while b > 0 && bytes[b - 1].is_ascii_whitespace() {
                    b -= 1;
                }
                if b > 0 && matches!(bytes[b - 1], b':' | b'|' | b'&' | b'=') {
                    return true;
                }
                if b >= 4
                    && bytes[b - 4..b] == *b"more"
                    && (b == 4 || !(bytes[b - 5].is_ascii_alphanumeric() || bytes[b - 5] == b'_'))
                {
                    return true;
                }
            }
            i += 3;
        } else {
            i += 1;
        }
    }
    false
}

pub(super) fn is_valid_worker_specifier(spec: &str) -> bool {
    let rest = if let Some(r) = spec.strip_prefix("./") {
        r
    } else if let Some(r) = spec.strip_prefix("../") {
        r
    } else {
        return false;
    };
    !rest.is_empty() && !rest.contains(['\\', '?', '#'])
}

// ---------------------------------------------------------------------------
// AST predicates mirroring `declarations.js` / `sites.js` / `origins.js`
// ---------------------------------------------------------------------------

pub(super) fn is_accessor_kind(k: SyntaxKind) -> bool {
    matches!(k, SyntaxKind::GetAccessor | SyntaxKind::SetAccessor)
}

pub(super) fn is_call_or_new(k: SyntaxKind) -> bool {
    matches!(k, SyntaxKind::CallExpression | SyntaxKind::NewExpression)
}

pub(super) fn declaration_kind(session: &mut TsSession<'_>, node: NodeId) -> Option<&'static str> {
    match session.read().node_kind(node) {
        SyntaxKind::ClassDeclaration | SyntaxKind::ClassExpression => Some("class"),
        SyntaxKind::EnumDeclaration => Some("enum"),
        SyntaxKind::FunctionDeclaration | SyntaxKind::FunctionExpression => Some("function"),
        SyntaxKind::InterfaceDeclaration => Some("interface"),
        SyntaxKind::ModuleDeclaration => Some("namespace"),
        SyntaxKind::TypeAliasDeclaration | SyntaxKind::JSTypeAliasDeclaration => Some("type"),
        SyntaxKind::MethodDeclaration | SyntaxKind::MethodSignature => Some("method"),
        SyntaxKind::Constructor => Some("constructor"),
        SyntaxKind::GetAccessor
        | SyntaxKind::SetAccessor
        | SyntaxKind::PropertyDeclaration
        | SyntaxKind::PropertySignature => Some("property"),
        SyntaxKind::VariableDeclaration => {
            let name = session.ast().node_declaration_name(node)?;
            (session.read().node_kind(name) == SyntaxKind::Identifier).then_some("variable")
        }
        _ => None,
    }
}

pub(super) fn name_of(session: &mut TsSession<'_>, node: NodeId) -> Option<String> {
    if session.read().node_kind(node) == SyntaxKind::Constructor {
        return Some("constructor".to_string());
    }
    let name = session.ast().node_declaration_name(node)?;
    let text = session.read().node_text(name);
    (!text.is_empty()).then_some(text)
}

pub(super) fn function_value(session: &mut TsSession<'_>, node: NodeId) -> Option<NodeId> {
    let k = session.read().node_kind(node);
    if !matches!(
        k,
        SyntaxKind::VariableDeclaration | SyntaxKind::PropertyDeclaration
    ) {
        return None;
    }
    let init = session.ast().node_variable_initializer(node)?;
    let ik = session.read().node_kind(init);
    matches!(
        ik,
        SyntaxKind::ArrowFunction | SyntaxKind::FunctionExpression
    )
    .then_some(init)
}

pub(super) fn is_callable(session: &mut TsSession<'_>, node: NodeId) -> bool {
    session.read().node_is_function_like(node) || function_value(session, node).is_some()
}

pub(super) fn is_type_only_decl(session: &TsSession<'_>, node: NodeId) -> bool {
    matches!(
        session.read().node_kind(node),
        SyntaxKind::InterfaceDeclaration
            | SyntaxKind::TypeAliasDeclaration
            | SyntaxKind::MethodSignature
            | SyntaxKind::PropertySignature
    )
}

pub(super) fn top_level(session: &mut TsSession<'_>, node: NodeId) -> bool {
    let Some(parent) = session.ast().node_parent(node) else {
        return false;
    };
    if session.read().node_kind(node) == SyntaxKind::VariableDeclaration {
        if session.read().node_kind(parent) != SyntaxKind::VariableDeclarationList {
            return false;
        }
        let Some(stmt) = session.ast().node_parent(parent) else {
            return false;
        };
        if session.read().node_kind(stmt) != SyntaxKind::VariableStatement {
            return false;
        }
        let Some(root) = session.ast().node_parent(stmt) else {
            return false;
        };
        return session.read().node_kind(root) == SyntaxKind::SourceFile;
    }
    session.read().node_kind(parent) == SyntaxKind::SourceFile
}

pub(super) fn selected_for_legacy(
    session: &mut TsSession<'_>,
    node: NodeId,
    owners: &FxHashSet<NodeId>,
) -> bool {
    let k = session.read().node_kind(node);
    if k == SyntaxKind::EnumMember {
        return session
            .ast()
            .node_parent(node)
            .is_some_and(|p| owners.contains(&p));
    }
    let Some(kind) = declaration_kind(session, node) else {
        return false;
    };
    if matches!(kind, "constructor" | "method" | "property") {
        let Some(parent) = session.ast().node_parent(node) else {
            return false;
        };
        let pk = session.read().node_kind(parent);
        return owners.contains(&parent)
            && (pk.is_class_like() || pk == SyntaxKind::InterfaceDeclaration);
    }
    top_level(session, node) || matches!(kind, "function" | "class")
}

fn native_scope(session: &mut TsSession<'_>, node: NodeId, label: &str) -> String {
    let sp = session.node_span(node);
    format!("<{label}@{}:{}>", sp.line, sp.column)
}

fn scope_name(session: &mut TsSession<'_>, node: NodeId, child: NodeId) -> Option<String> {
    let k = session.read().node_kind(node);
    if session.read().node_is_function_like(node) {
        if let Some(parent) = session.ast().node_parent(node)
            && session.read().node_kind(parent) == SyntaxKind::VariableDeclaration
            && session.ast().node_variable_initializer(parent) == Some(node)
            && let Some(pname) = session.ast().node_declaration_name(parent)
        {
            return Some(session.read().node_text(pname));
        }
        return name_of(session, node).or_else(|| Some(native_scope(session, node, "callback")));
    }
    if k.is_class_like()
        || matches!(
            k,
            SyntaxKind::ModuleDeclaration
                | SyntaxKind::InterfaceDeclaration
                | SyntaxKind::EnumDeclaration
        )
    {
        return name_of(session, node).or_else(|| Some(native_scope(session, node, "class")));
    }
    if matches!(
        k,
        SyntaxKind::PropertySignature
            | SyntaxKind::PropertyDeclaration
            | SyntaxKind::MethodSignature
            | SyntaxKind::TypeAliasDeclaration
    ) {
        return name_of(session, node);
    }
    if k == SyntaxKind::Block
        && !session
            .ast()
            .node_parent(node)
            .is_some_and(|p| session.read().node_is_function_like(p))
    {
        return Some(native_scope(session, node, "block"));
    }
    if k == SyntaxKind::VariableDeclaration
        && session.ast().node_type_annotation(node) == Some(child)
        && let Some(name_node) = session.ast().node_declaration_name(node)
        && session.read().node_kind(name_node) == SyntaxKind::Identifier
        && let Some(list) = session.ast().node_parent(node)
        && session.read().node_kind(list) == SyntaxKind::VariableDeclarationList
        && let Some(stmt) = session.ast().node_parent(list)
        && session.read().node_kind(stmt) == SyntaxKind::VariableStatement
        && let Some(container) = session.ast().node_parent(stmt)
        && matches!(
            session.read().node_kind(container),
            SyntaxKind::SourceFile | SyntaxKind::ModuleBlock
        )
    {
        return session.read().node_literal_text(name_node);
    }
    None
}

pub(super) fn qualified_name(session: &mut TsSession<'_>, node: NodeId, name: &str) -> String {
    if top_level(session, node) {
        return name.to_string();
    }
    let first = scope_name(session, node, node).unwrap_or_else(|| name.to_string());
    let mut scopes = vec![first];
    let mut child = node;
    while let Some(parent) = session.ast().node_parent(child) {
        if session.read().node_kind(parent) == SyntaxKind::SourceFile {
            break;
        }
        if let Some(sc) = scope_name(session, parent, child) {
            scopes.push(sc);
        }
        child = parent;
    }
    scopes.reverse();
    scopes.join(".")
}
