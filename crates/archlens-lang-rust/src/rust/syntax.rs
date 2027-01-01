mod block;
mod comments;
mod use_tree;

use std::cell::RefCell;
use std::sync::{Arc, Mutex, OnceLock};

use rayon::prelude::*;
use regex::Regex;
use rustc_hash::FxHashMap;
use sha2::{Digest, Sha256};
use tree_sitter::{Node, Parser, Tree};

pub(crate) use comments::without_comments;
pub use comments::{RawRustComment, extract_rust_comments};

/// Compact, owned per-file extraction produced while a single `tree_sitter::Tree` is alive.
/// Never retains the `Tree` or source `String`.
#[derive(Clone, Debug)]
pub(crate) struct RustFileSummary {
    pub(crate) has_error: bool,
    pub(crate) first_error_line: Option<u32>,
    pub(crate) body: ModuleBlockSummary,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct ModuleBlockSummary {
    pub(crate) decls: Vec<String>,
    pub(crate) enum_variants: Vec<(String, Vec<String>)>,
    pub(crate) exported_macros: Vec<String>,
    pub(crate) has_glob_reexport: bool,
    pub(crate) has_item_macro: bool,
    pub(crate) macro_mod_decls: Vec<(u32, String)>,
    pub(crate) macro_limits: Vec<(u32, String)>,
    pub(crate) mod_decls: Vec<ModDeclSummary>,
    pub(crate) uses: Vec<UseSummary>,
}

#[derive(Clone, Debug)]
pub(crate) struct ModDeclSummary {
    pub(crate) name: String,
    pub(crate) line: u32,
    pub(crate) column: u32,
    pub(crate) own_cfg: Option<String>,
    pub(crate) path_attr: Option<String>,
    pub(crate) inline_body: Option<Box<ModuleBlockSummary>>,
}

#[derive(Clone, Debug)]
pub(crate) struct UseSummary {
    pub(crate) segments: Vec<String>,
    pub(crate) alias: Option<String>,
    pub(crate) is_pub: bool,
    pub(crate) line: u32,
    pub(crate) declaration_line: u32,
    pub(crate) declaration_column: u32,
    pub(crate) unparsed: bool,
    pub(crate) raw_path: String,
    /// Relative nested-block suffix (`":row:col..."`) appended to the owning module's `id`.
    pub(crate) scope_suffix: String,
    /// Effective `#[cfg]` accumulated from enclosing non-`mod` scopes inside this module block.
    pub(crate) rel_cfg: Option<String>,
}

// @topic rust-cargo-analysis
/// Deduplicates compact `RustFileSummary` entries by SHA-256 of the `.rs` file bytes.
/// Never stores `tree_sitter::Tree` or source `String` values.
#[derive(Default)]
pub struct RustSummaryCache {
    entries: Mutex<FxHashMap<[u8; 32], Option<Arc<RustFileSummary>>>>,
}

impl RustSummaryCache {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn clear(&self) {
        self.entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
    }
}

fn sha256_bytes(bytes: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher.finalize().into()
}

thread_local! {
    static TL_PARSER: RefCell<Parser> = {
        let mut parser = Parser::new();
        parser
            .set_language(&tree_sitter_rust::LANGUAGE.into())
            .expect("load tree-sitter-rust grammar");
        RefCell::new(parser)
    };
}

pub(super) fn parse_tree(source: &str) -> Option<Tree> {
    TL_PARSER.with(|cell| cell.borrow_mut().parse(source, None))
}

/// Parses one `.rs` file on the current thread, extracts its compact summary,
/// and drops the `tree_sitter::Tree` immediately before returning.
fn parse_and_extract(source: &str) -> Option<Arc<RustFileSummary>> {
    let tree = parse_tree(source)?;
    let summary = extract_file_summary(tree.root_node(), source);
    drop(tree);
    Some(Arc::new(summary))
}

/// Parses all missing `.rs` files in parallel (dropping each `Tree` right after extraction)
/// and returns summaries keyed by file path slice borrowed from `sources`.
pub(crate) fn extract_batch<'a>(
    cache: Option<&RustSummaryCache>,
    sources: &[(&'a str, &'a str)],
) -> FxHashMap<&'a str, Option<Arc<RustFileSummary>>> {
    let mut out: FxHashMap<&'a str, Option<Arc<RustFileSummary>>> =
        FxHashMap::with_capacity_and_hasher(sources.len(), Default::default());
    let mut path_hashes: Vec<(&'a str, [u8; 32])> = Vec::with_capacity(sources.len());
    let mut missing_map: FxHashMap<[u8; 32], &'a str> = FxHashMap::default();
    let mut missing: Vec<([u8; 32], &'a str)> = Vec::new();
    let mut local_hits: FxHashMap<[u8; 32], Option<Arc<RustFileSummary>>> = FxHashMap::default();

    if let Some(c) = cache {
        let guard = c.entries.lock().unwrap_or_else(|e| e.into_inner());
        for &(path, src) in sources {
            let hash = sha256_bytes(src.as_bytes());
            path_hashes.push((path, hash));
            if let Some(hit) = guard.get(&hash) {
                local_hits.insert(hash, hit.clone());
            } else if missing_map.insert(hash, src).is_none() {
                missing.push((hash, src));
            }
        }
    } else {
        for &(path, src) in sources {
            let hash = sha256_bytes(src.as_bytes());
            path_hashes.push((path, hash));
            if missing_map.insert(hash, src).is_none() {
                missing.push((hash, src));
            }
        }
    }

    if !missing.is_empty() {
        let extracted: Vec<([u8; 32], Option<Arc<RustFileSummary>>)> = missing
            .into_par_iter()
            .map(|(hash, src)| (hash, parse_and_extract(src)))
            .collect();

        if let Some(c) = cache {
            let mut guard = c.entries.lock().unwrap_or_else(|e| e.into_inner());
            for (hash, summary) in extracted {
                guard.insert(hash, summary.clone());
                local_hits.insert(hash, summary);
            }
        } else {
            for (hash, summary) in extracted {
                local_hits.insert(hash, summary);
            }
        }
    }

    for (path, hash) in path_hashes {
        let summary = local_hits.get(&hash).cloned().flatten();
        out.insert(path, summary);
    }
    out
}

#[inline]
fn node_text<'a>(node: Node<'a>, source: &'a str) -> &'a str {
    &source[node.byte_range()]
}

#[inline]
fn pos_of(node: Node<'_>) -> (u32, u32) {
    let p = node.start_position();
    (p.row as u32 + 1, p.column as u32 + 1)
}

// @topic syntax-tree-extraction
pub(crate) fn unraw_identifier(name: &str) -> &str {
    name.strip_prefix("r#").unwrap_or(name)
}

pub(crate) fn unwrap_attribute(attribute_or_content: &str) -> &str {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"(?s)^#!?\s*\[(.*)\]$").unwrap());
    let trimmed = attribute_or_content.trim();
    match re.captures(trimmed) {
        Some(caps) => caps.get(1).unwrap().as_str(),
        None => attribute_or_content,
    }
}

pub(crate) fn attr_path(attribute_or_content: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"^\s*([\w:]+(?:\s*::\s*[\w:]+)*)").unwrap());
    let clean = without_comments(unwrap_attribute(attribute_or_content));
    match re.captures(&clean) {
        Some(caps) => caps[1].chars().filter(|c| !c.is_whitespace()).collect(),
        None => String::new(),
    }
}

fn cfg_value(attributes: &[&str]) -> Option<String> {
    let mut values: Vec<&str> = Vec::new();
    for &attr in attributes {
        if !attr.contains("cfg") {
            continue;
        }
        let p = attr_path(attr);
        if p == "cfg" || p == "cfg_attr" {
            let t = attr.trim();
            values.push(if t.len() >= 3 {
                t[2..t.len() - 1].trim()
            } else {
                ""
            });
        }
    }
    if values.is_empty() {
        None
    } else {
        Some(values.join(" && "))
    }
}

pub(crate) fn combine_cfg(outer: Option<&str>, inner: Option<&str>) -> Option<String> {
    match (
        outer.filter(|s| !s.is_empty()),
        inner.filter(|s| !s.is_empty()),
    ) {
        (Some(a), Some(b)) => Some(format!("{a} && {b}")),
        (Some(a), None) => Some(a.to_string()),
        (None, Some(b)) => Some(b.to_string()),
        (None, None) => None,
    }
}

pub(crate) fn path_attribute<'a>(attributes: &[&'a str]) -> Option<&'a str> {
    if !attributes.iter().any(|a| a.contains("path")) {
        return None;
    }
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r#"^#\[\s*path\s*=\s*"([^"]*)"\s*\]$"#).unwrap());
    attributes
        .iter()
        .find_map(|attr| re.captures(attr).map(|c| c.get(1).unwrap().as_str()))
}

pub(crate) fn is_file_macro(name: &str) -> bool {
    name == "include"
        || (name.starts_with("include_") && name != "include_str" && name != "include_bytes")
}

fn macro_of<'a>(node: Node<'a>) -> Option<Node<'a>> {
    if node.kind() == "macro_invocation" {
        return Some(node);
    }
    if node.kind() == "expression_statement" {
        let first = node.named_child(0)?;
        if first.kind() == "macro_invocation" {
            return Some(first);
        }
    }
    None
}

fn first_error(node: Node<'_>) -> Option<Node<'_>> {
    if node.kind() == "ERROR" {
        return Some(node);
    }
    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        if child.has_error()
            && let Some(found) = first_error(child)
        {
            return Some(found);
        }
    }
    if node.has_error() { Some(node) } else { None }
}

#[inline]
fn is_skippable_for_uses(kind: &str) -> bool {
    matches!(
        kind,
        "line_comment"
            | "block_comment"
            | "attribute_item"
            | "inner_attribute_item"
            | "token_tree"
            | "string_literal"
            | "raw_string_literal"
            | "char_literal"
            | "integer_literal"
            | "float_literal"
            | "boolean_literal"
            | "identifier"
            | "type_identifier"
            | "primitive_type"
            | "field_identifier"
            | "metavariable"
            | "lifetime"
            | "visibility_modifier"
            | "parameters"
            | "type_parameters"
            | "type_arguments"
            | "where_clause"
    )
}

fn has_macro_item_like(tokens: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE
        .get_or_init(|| Regex::new(r"\b(?:pub(?:\([^)]*\))?\s+)?(?:mod|use)\s+[A-Za-z_]").unwrap());
    re.is_match(tokens)
}

fn macro_mod_names(tokens: &str) -> Vec<&str> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"\b(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)").unwrap()
    });
    re.captures_iter(tokens)
        .map(|c| c.get(1).unwrap().as_str())
        .collect()
}

fn extract_file_summary(root: Node<'_>, source: &str) -> RustFileSummary {
    let has_error = root.has_error();
    let first_error_line = if has_error {
        first_error(root).map(|err| pos_of(err).0)
    } else {
        None
    };
    let mut body = ModuleBlockSummary::default();
    block::extract_block_summary(root, source, &mut body, true, "", None);
    RustFileSummary {
        has_error,
        first_error_line,
        body,
    }
}
