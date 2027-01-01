use super::handles::Handles;
use super::source::{raw_end, raw_pos};
use crate::scanner::with_scanner;
use archlens_types::ts::{FileId, NodeId};
use rustc_hash::FxHashMap;
use std::collections::HashSet;
use std::fmt::Write as _;
use tsrs_ast::{self as ast, Kind, Node, SourceFile};
use tsrs_core::{P, ScriptTarget};
use tsrs_scanner::{Scanner, skip_trivia};

#[derive(Default)]
pub(super) struct Fingerprints {
    semantic_indices: FxHashMap<FileId, SemanticIndex>,
}

struct SemanticToken {
    start: u32,
    end: u32,
    kind: i16,
}

struct SemanticIndex {
    tokens: Vec<SemanticToken>,
    statement_ends: HashSet<u32>,
}

struct KindNameBuffer<'a> {
    bytes: &'a mut [u8; 64],
    len: usize,
}

impl std::fmt::Write for KindNameBuffer<'_> {
    fn write_str(&mut self, text: &str) -> std::fmt::Result {
        let end = self.len + text.len();
        self.bytes[self.len..end].copy_from_slice(text.as_bytes());
        self.len = end;
        Ok(())
    }
}

// Enum discriminants change between tsrs releases; the generated kind names do not.
fn format_kind(kind: Kind, buf: &mut [u8; 64]) -> &[u8] {
    let mut name = KindNameBuffer { bytes: buf, len: 0 };
    write!(name, "{kind:?}").expect("writing a kind name into its fixed buffer");
    let KindNameBuffer { bytes, len } = name;
    &bytes[..len]
}

fn collect_semantic_syntax(
    sf: P<SourceFile>,
    root: P<Node>,
    regex_spans: &mut Vec<(u32, u32)>,
    jsx_spans: &mut FxHashMap<u32, u32>,
    jsx_attr_spans: &mut FxHashMap<u32, u32>,
    statement_ends: &mut HashSet<u32>,
) {
    let mut stack = vec![root];
    let mut children = Vec::new();
    while let Some(node) = stack.pop() {
        match node.kind() {
            Kind::RegularExpressionLiteral => {
                regex_spans.push((super::source::node_start_byte(sf, node), raw_end(node)));
            }
            Kind::JsxText => {
                jsx_spans.insert(raw_pos(node), raw_end(node));
            }
            Kind::JsxAttribute => {
                if let Some(init) = node.as_jsx_attribute().initializer()
                    && init.kind() == Kind::StringLiteral
                    && !ast::is_unterminated_literal(init)
                    && node
                        .parent()
                        .and_then(|attrs| attrs.parent())
                        .is_some_and(|tag| {
                            let end = raw_end(tag) as usize;
                            end > 0 && sf.text().as_bytes().get(end - 1) == Some(&b'>')
                        })
                {
                    jsx_attr_spans.insert(super::source::node_start_byte(sf, init), raw_end(init));
                }
            }
            _ => {}
        }
        if ast::is_statement(node) {
            statement_ends.insert(raw_end(node));
        }
        children.clear();
        node.for_each_child_static(&mut |child| {
            children.push(child);
            false
        });
        stack.extend(children.drain(..).rev());
    }
}

fn build_semantic_index(sf: P<SourceFile>) -> SemanticIndex {
    let mut regex_spans = Vec::new();
    let mut jsx_spans = FxHashMap::default();
    let mut jsx_attr_spans = FxHashMap::default();
    let mut statement_ends = HashSet::new();
    collect_semantic_syntax(
        sf,
        sf.as_node(),
        &mut regex_spans,
        &mut jsx_spans,
        &mut jsx_attr_spans,
        &mut statement_ends,
    );
    regex_spans.sort_by_key(|&(start, end)| (start, end));

    let text = sf.text();
    let mut scanner = Scanner::new();
    scanner.set_skip_trivia(true);
    scanner.set_script_target(ScriptTarget::LATEST);
    scanner.set_language_variant(sf.language_variant());
    scanner.set_text(text);

    let mut tokens = Vec::new();
    let mut braces: Vec<bool> = Vec::new();
    let mut regex_idx = 0usize;
    loop {
        // Consume JSX text before `scan()` can skip comment-like sequences or runs of spaces.
        let pos = scanner.token_end();
        if let Some(&jsx_end) = jsx_spans.get(&pos)
            && jsx_end > pos
            && jsx_end as usize <= text.len()
        {
            tokens.push(SemanticToken {
                start: pos,
                end: jsx_end,
                kind: Kind::JsxText as i16,
            });
            scanner.reset_token_state(jsx_end);
            continue;
        }
        // JSX attribute string literals allow raw line breaks and treat `\"` literally; consume
        // them from the AST before normal expression scanning can split or escape them.
        if !jsx_attr_spans.is_empty() {
            let attr_start = skip_trivia(text, pos);
            if let Some(&attr_end) = jsx_attr_spans.get(&attr_start)
                && attr_end > attr_start
                && attr_end as usize <= text.len()
            {
                tokens.push(SemanticToken {
                    start: attr_start,
                    end: attr_end,
                    kind: Kind::StringLiteral as i16,
                });
                scanner.reset_token_state(attr_end);
                continue;
            }
        }
        let mut kind = scanner.scan();
        if kind == Kind::EndOfFile {
            break;
        }
        let start = scanner.token_start();
        while regex_idx < regex_spans.len() && regex_spans[regex_idx].0 < start {
            regex_idx += 1;
        }
        if regex_spans.get(regex_idx).is_some_and(|&(s, _)| s == start) {
            kind = scanner.re_scan_slash_token(false);
        }
        if kind == Kind::CloseBraceToken && braces.pop() == Some(true) {
            kind = scanner.re_scan_template_token(false);
        }
        if kind == Kind::OpenBraceToken {
            braces.push(false);
        }
        if matches!(kind, Kind::TemplateHead | Kind::TemplateMiddle) {
            braces.push(true);
        }
        if kind == Kind::PrivateIdentifier && scanner.token_end() == start {
            kind = scanner.re_scan_hash_token();
        }
        tokens.push(SemanticToken {
            start,
            end: scanner.token_end(),
            kind: kind as i16,
        });
    }
    SemanticIndex {
        tokens,
        statement_ends,
    }
}

pub(super) fn node_semantic_fingerprint(
    fingerprints: &mut Fingerprints,
    handles: &mut Handles,
    id: NodeId,
) -> String {
    use sha2::{Digest, Sha256};
    let n = handles.node(id);
    let Some(sf) = ast::get_source_file_of_node(n) else {
        return String::new();
    };
    let file_id = handles.intern_file(sf);
    let index = fingerprints
        .semantic_indices
        .entry(file_id)
        .or_insert_with(|| build_semantic_index(sf));
    let text = sf.text();
    let is_sf = n.kind() == Kind::SourceFile;
    let start = if is_sf {
        0
    } else {
        super::source::node_start_byte(sf, n)
    };
    let end = super::source::raw_end(n).min(text.len() as u32);
    let statement = is_sf || ast::is_statement(n);

    let low = index.tokens.partition_point(|t| t.start < start);
    let mut hasher = Sha256::new();
    let mut first = true;
    let mut kind_buf = [0u8; 64];
    for tok in &index.tokens[low..] {
        if tok.end > end {
            break;
        }
        if !first {
            hasher.update([0u8]);
        }
        first = false;
        let k = format_kind(Kind::from_i16(tok.kind), &mut kind_buf);
        hasher.update(k);
        hasher.update(b":");
        hasher.update(&text.as_bytes()[tok.start as usize..tok.end as usize]);
        if (tok.end < end || statement) && index.statement_ends.contains(&tok.end) {
            hasher.update(b"\0statement-boundary");
        }
    }
    if !is_sf && first && start < end {
        // File-level scanning skips `/** ... */` trivia, so JSDoc AST nodes (such as
        // `@typedef`, `@returns {{ ... }}`, and `@type {import(...)}`) contain no indexed
        // tokens; normalize and scan the node's own text so real edits change its hash while
        // JSDoc margin/formatting changes do not.
        let raw = &text[start as usize..end as usize];
        let normalized = tsrs_scanner::normalize_jsdoc_type_source_text(raw);
        with_scanner(&normalized, Some(sf.language_variant()), |scanner| {
            scanner.set_skip_jsdoc_leading_asterisks(true);
            let mut braces: Vec<bool> = Vec::new();
            loop {
                let mut kind = scanner.scan();
                if kind == Kind::EndOfFile {
                    break;
                }
                let tok_start = scanner.token_start();
                if kind == Kind::CloseBraceToken && braces.pop() == Some(true) {
                    kind = scanner.re_scan_template_token(false);
                }
                if kind == Kind::OpenBraceToken {
                    braces.push(false);
                }
                if matches!(kind, Kind::TemplateHead | Kind::TemplateMiddle) {
                    braces.push(true);
                }
                if kind == Kind::PrivateIdentifier && scanner.token_end() == tok_start {
                    kind = scanner.re_scan_hash_token();
                }
                if !first {
                    hasher.update([0u8]);
                }
                first = false;
                let k = format_kind(kind, &mut kind_buf);
                hasher.update(k);
                hasher.update(b":");
                hasher.update(scanner.token_text().as_bytes());
            }
        });
    }
    let digest = hasher.finalize();
    digest.iter().map(|b| format!("{b:02x}")).collect()
}
