use archlens_core::js;
use archlens_types::is_js_space;
use indexmap::IndexSet;

use crate::contract_proof::find_top_level;
use crate::facts::ReportFacts;
use archlens_report_model::records::{ContractTypeKind, FlowSide, ResolvedPortTypeDef};
use archlens_report_model::text_scan::{at, run_end, string, units};

use super::normalize::{balanced, skip_literal_or_comment, space_and_comments};
use super::sources::{MAX_EXTRACTED_DEF_LINES, definition, join_capped};

pub(super) struct Found {
    pub(super) definition: String,
    pub(super) line: usize,
}

fn find_item_body_end(src: &[u16], start: usize, word: &str) -> Result<usize, usize> {
    let mut j = start;
    // struct / enum: past any `where ...` up to `{`, `(`, or `;`.
    while j < src.len() {
        let after = skip_literal_or_comment(src, j);
        if after > j {
            j = after;
            continue;
        }
        match at(src, j) {
            Some('{') => {
                if let Some(end) = balanced(src, j, '{', '}') {
                    return Ok(end);
                }
                break;
            }
            Some('(') if word == "struct" => {
                if let Some(end) = balanced(src, j, '(', ')') {
                    let mut k = space_and_comments(src, end);
                    if at(src, k) == Some(';') {
                        k += 1;
                    }
                    return Ok(k);
                }
                break;
            }
            Some(';') if word == "struct" => return Ok(j + 1),
            _ => j += 1,
        }
    }
    Err(j)
}

pub(super) fn find_rust_type_def(source: &str, ident: &str) -> Option<Found> {
    let src = units(source);
    let found = |start: usize, end: usize| {
        let text = string(&src[start..end]);
        // `split(/\r?\n/)`: a `\r` goes only where a `\n` follows it.
        let normalized = text.replace("\r\n", "\n");
        let cut = normalized.split('\n').count() > MAX_EXTRACTED_DEF_LINES;
        Some(Found {
            definition: join_capped(normalized.split('\n'), cut),
            line: 1 + src[..start]
                .iter()
                .filter(|&&u| u == u16::from(b'\n'))
                .count(),
        })
    };
    let rust_word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let mut i = 0;
    let mut last_pub = None;
    while i < src.len() {
        let after = skip_literal_or_comment(&src, i);
        if after > i {
            last_pub = None;
            i = after;
            continue;
        }
        let c = at(&src, i).unwrap_or_default();
        if is_js_space(c) {
            i += 1;
            continue;
        }
        if !(c.is_ascii_alphabetic() || c == '_') {
            last_pub = None;
            i += 1;
            continue;
        }
        let word_start = i;
        i = run_end(&src, i, rust_word);
        let word = string(&src[word_start..i]);
        if word == "pub" {
            last_pub = Some(word_start);
            let mut j = space_and_comments(&src, i);
            if at(&src, j) == Some('(')
                && let Some(next) = balanced(&src, j, '(', ')')
            {
                j = next;
            }
            i = j;
            continue;
        }
        if !matches!(word.as_str(), "struct" | "enum" | "type") {
            last_pub = None;
            continue;
        }
        let start = last_pub.take().unwrap_or(word_start);
        let name_start = space_and_comments(&src, i);
        let mut j = run_end(&src, name_start, rust_word);
        if string(&src[name_start..j]) != ident {
            i = j;
            continue;
        }
        j = space_and_comments(&src, j);
        if at(&src, j) == Some('<') {
            let Some(next) = balanced(&src, j, '<', '>') else {
                i = j + 1;
                continue;
            };
            j = space_and_comments(&src, next);
        }

        if word == "type" {
            if at(&src, j) != Some('=') {
                i = j;
                continue;
            }
            j += 1;
            let end = find_top_level(&src[j..], skip_literal_or_comment, |_, c| c == ';')?;
            return found(start, j + end + 1);
        }

        match find_item_body_end(&src, j, word.as_str()) {
            Ok(end) => return found(start, end),
            Err(next) => i = next,
        }
    }
    None
}

fn crate_root_prefix(path: &str) -> Option<&str> {
    path.find("/src/")
        .or_else(|| path.rfind('/'))
        .map(|slash| &path[..=slash])
}

pub(super) fn resolve_rust_type_def(
    ident: &str,
    side: FlowSide,
    preferred: &IndexSet<&str>,
    facts: &ReportFacts<'_>,
) -> Option<ResolvedPortTypeDef> {
    let sources = match side {
        FlowSide::Base => &facts.data.review.sources.base,
        FlowSide::Head => &facts.data.review.sources.head,
    };
    let mut all: Vec<&str> = sources
        .keys()
        .map(String::as_str)
        .filter(|path| path.ends_with(".rs"))
        .collect();
    if all.is_empty() {
        return None;
    }
    all.sort_by(|a, b| js::js_cmp(a, b));

    let prefixes: Vec<&str> = preferred
        .iter()
        .filter_map(|path| crate_root_prefix(path))
        .filter(|prefix| !prefix.is_empty())
        .collect();
    let (local, remaining): (Vec<&str>, Vec<&str>) = all
        .into_iter()
        .filter(|path| !preferred.contains(path))
        .partition(|path| prefixes.iter().any(|prefix| path.starts_with(prefix)));

    preferred
        .iter()
        .copied()
        .chain(local)
        .chain(remaining)
        .find_map(|path| {
            let text = sources.get(path).filter(|text| text.contains(ident))?;
            let found = find_rust_type_def(text, ident)?;
            let source = format!("{path}:{}", found.line);
            Some(definition(
                ident,
                ContractTypeKind::Rust,
                found.definition,
                source,
            ))
        })
}
