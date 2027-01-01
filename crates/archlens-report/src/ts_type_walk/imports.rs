use std::collections::HashMap;
use std::sync::LazyLock;

use archlens_tsrs::{TsSession, utf16::slice_utf16};
use archlens_types::{DiagnosticInfo, FileId, NodeId, SyntaxKind};
use indexmap::IndexSet;
use regex::Regex;

static CANNOT_FIND_MODULE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"Cannot find module ['"]([^'"]+)['"]"#).unwrap());
static QUOTED_LITERAL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"^['"](.+)['"]$"#).unwrap());

fn diagnostic_text(diag: &DiagnosticInfo) -> String {
    if diag.message_chain.is_empty() {
        return diag.text.clone();
    }
    let mut out = diag.text.clone();
    for part in &diag.message_chain {
        out.push(' ');
        out.push_str(part);
    }
    out
}

fn strip_quotes(text: &str) -> &str {
    if text.len() >= 2 {
        let mut chars = text.chars();
        if let (Some(first), Some(last)) = (chars.next(), chars.next_back())
            && ((first == '\'' && last == '\'')
                || (first == '"' && last == '"')
                || (first == '`' && last == '`'))
        {
            return &text[first.len_utf8()..text.len() - last.len_utf8()];
        }
    }
    text
}

fn unresolved_imports(session: &mut TsSession<'_>, file: FileId) -> IndexSet<String> {
    let mut missing = IndexSet::new();
    let diags = session.semantic_diagnostics(file);
    let text = session.file_text(file);
    for diag in diags {
        if diag.code != 2307 && diag.code != 2792 {
            continue;
        }
        let msg = diagnostic_text(&diag);
        let literal = slice_utf16(text, diag.pos, diag.end);
        let name = CANNOT_FIND_MODULE_RE
            .captures(&msg)
            .and_then(|c| c.get(1).map(|m| m.as_str().to_string()))
            .or_else(|| {
                QUOTED_LITERAL_RE
                    .captures(literal)
                    .and_then(|c| c.get(1).map(|m| m.as_str().to_string()))
            });
        missing.insert(name.unwrap_or(msg));
    }
    missing
}

pub(super) fn record(
    session: &mut TsSession<'_>,
    file: FileId,
    reachable: &mut IndexSet<String>,
    by_file: &mut HashMap<FileId, IndexSet<String>>,
) {
    if by_file.contains_key(&file) {
        return;
    }
    let names = unresolved_imports(session, file);
    for name in names.iter() {
        reachable.insert(name.to_string());
    }
    by_file.insert(file, names);
}

pub(super) fn check_module(
    session: &mut TsSession<'_>,
    literal: NodeId,
    reachable: &mut IndexSet<String>,
    direct: &mut IndexSet<String>,
    by_file: &mut HashMap<FileId, IndexSet<String>>,
) {
    let file = session.ast().node_file(literal);
    let Some(file) = file else {
        return;
    };
    record(session, file, reachable, by_file);
    let text = session.read().node_text(literal);
    let raw = strip_quotes(&text);
    let lit_kind = session.read().node_kind(literal);
    let lit_text = if matches!(
        lit_kind,
        SyntaxKind::StringLiteral | SyntaxKind::NoSubstitutionTemplateLiteral
    ) {
        session.read().node_literal_text(literal)
    } else {
        None
    };
    if let Some(missing) = by_file.get(&file) {
        if missing.contains(raw) {
            direct.insert(raw.to_string());
        } else if let Some(ref val) = lit_text
            && missing.contains(val)
        {
            direct.insert(val.clone());
        }
    }
}

pub(super) fn imported(
    session: &mut TsSession<'_>,
    decl: NodeId,
    reachable: &mut IndexSet<String>,
    direct: &mut IndexSet<String>,
    by_file: &mut HashMap<FileId, IndexSet<String>>,
) {
    let kind = session.read().node_kind(decl);
    if !matches!(
        kind,
        SyntaxKind::ImportSpecifier
            | SyntaxKind::ImportClause
            | SyntaxKind::NamespaceImport
            | SyntaxKind::ImportEqualsDeclaration
    ) {
        return;
    }
    let mut cur = Some(decl);
    while let Some(node) = cur {
        let nk = session.read().node_kind(node);
        let specifier = if matches!(
            nk,
            SyntaxKind::ImportDeclaration | SyntaxKind::ImportEqualsDeclaration
        ) {
            session.ast().node_import_export_specifier(node)
        } else {
            None
        };
        if let Some(lit) = specifier {
            check_module(session, lit, reachable, direct, by_file);
            return;
        }
        cur = session.ast().node_parent(node);
    }
}

#[cfg(test)]
mod before_m7_tests {
    use super::slice_utf16;

    #[test]
    fn before_m7_slice_utf16_discriminators_keep_current_results() {
        let text = "a😀b";
        assert_eq!(
            [
                slice_utf16(text, 1, 2),
                slice_utf16(text, 2, 3),
                slice_utf16(text, 3, 2),
                slice_utf16(text, 4, 5),
            ],
            ["😀", "", "", ""]
        );
    }
}
