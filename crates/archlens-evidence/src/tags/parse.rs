//! Strict directive parser for `@<dimension> <slug | [slug, ...]>` inside comment blocks.

use std::collections::BTreeSet;

use super::lex::{CommentBlock, CommentKind, CommentSpan, TagLanguage};

pub(super) const STANDARD_DIMENSIONS: &[&str] = &["feature", "topic"];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum TagAttachmentHint {
    File,
    DeclarationOrMember,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct ParsedTag {
    pub dimension: String,
    pub value: String,
    /// 1-based line of the `@<dimension>` directive.
    pub tag_line: u32,
    /// 0-based index of this value within the directive for ID uniqueness on repeated values.
    pub value_index: usize,
    pub hint: TagAttachmentHint,
    /// 1-based start line of the enclosing comment block.
    pub block_start_line: u32,
    /// 1-based end line of the enclosing comment block.
    pub block_end_line: u32,
    /// 1-based line of the first non-trivia line after the block, if any.
    pub next_code_line: Option<u32>,
    /// When the block ends with `/* ... */` and non-whitespace follows on `block_end_line`, its 1-based end column.
    pub trailing_block_end_col: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct TagParseError {
    pub tag_line: u32,
    pub dimension: String,
    pub detail: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct ParseOutput {
    pub tags: Vec<ParsedTag>,
    pub errors: Vec<TagParseError>,
}

/// Validate a tag dimension name against `^[a-z][a-z0-9-]*$`.
pub fn is_valid_tag_dimension(dim: &str) -> bool {
    let mut bytes = dim.bytes();
    bytes.next().is_some_and(|b| b.is_ascii_lowercase())
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// Standard dimensions (`feature`, `topic`) combined with configured extra valid dimensions.
pub(super) fn allowed_dimensions(extra: Option<&[String]>) -> BTreeSet<String> {
    let mut dims: BTreeSet<String> = STANDARD_DIMENSIONS
        .iter()
        .map(|dim| (*dim).to_string())
        .collect();
    if let Some(extra) = extra {
        for dim in extra {
            if is_valid_tag_dimension(dim) {
                dims.insert(dim.clone());
            }
        }
    }
    dims
}

/// Validate a tag slug against `[a-z0-9][a-z0-9-]*`.
pub(super) fn is_valid_slug(slug: &str) -> bool {
    let mut bytes = slug.bytes();
    bytes
        .next()
        .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// Parse all tag directives in one comment block for the given allowed dimensions.
pub(super) fn parse_block(
    block: &CommentBlock,
    language: TagLanguage,
    dimensions: &BTreeSet<String>,
) -> ParseOutput {
    let hint = attachment_hint(block, language);
    let mut output = ParseOutput::default();
    for span in &block.spans {
        visit_span_lines(span, |tag_line, content| {
            parse_directive_line(block, hint, dimensions, tag_line, content, &mut output);
        });
    }
    output
}

fn attachment_hint(block: &CommentBlock, language: TagLanguage) -> TagAttachmentHint {
    if block.is_inner_doc {
        return TagAttachmentHint::File;
    }
    let file_header = block.at_top
        && (block.blank_line_after
            || block.next_code_line.is_none()
            || block
                .next_code_text
                .as_deref()
                .is_some_and(|text| starts_with_file_directive(language, text)));
    if file_header {
        TagAttachmentHint::File
    } else {
        TagAttachmentHint::DeclarationOrMember
    }
}

fn starts_with_file_directive(language: TagLanguage, text: &str) -> bool {
    match language {
        TagLanguage::TypeScript => {
            text.starts_with("import ")
                || text.starts_with("import{")
                || text.starts_with("import\"")
                || text.starts_with("import'")
                || text.starts_with("'use ")
                || text.starts_with("\"use ")
        }
        TagLanguage::Rust => {
            text.starts_with("use ")
                || text.starts_with("extern crate ")
                || text.starts_with("#![")
                || is_rust_external_mod(text)
        }
        TagLanguage::Wgsl => {
            text.starts_with("enable ")
                || text.starts_with("requires ")
                || text.starts_with("diagnostic")
                || text.starts_with("import ")
        }
    }
}

fn is_rust_external_mod(text: &str) -> bool {
    let head = text.split("//").next().unwrap_or(text).trim();
    let is_mod = head.starts_with("mod ")
        || head.starts_with("pub mod ")
        || head.starts_with("pub(crate) mod ")
        || head.starts_with("pub(super) mod ");
    is_mod && head.ends_with(';') && !head.contains('{')
}

fn visit_span_lines(span: &CommentSpan, mut on_line: impl FnMut(u32, &str)) {
    match span.kind {
        CommentKind::InnerDocLine => {
            let body = span.text.strip_prefix("//!").unwrap_or(&span.text).trim();
            on_line(span.start_line, body);
        }
        CommentKind::DocLine => {
            let body = span.text.strip_prefix("///").unwrap_or(&span.text).trim();
            on_line(span.start_line, body);
        }
        CommentKind::Line => {
            let body = span.text.strip_prefix("//").unwrap_or(&span.text).trim();
            on_line(span.start_line, body);
        }
        CommentKind::Block | CommentKind::InnerDocBlock => {
            let prefix = if span.kind == CommentKind::InnerDocBlock {
                "/*!"
            } else {
                "/*"
            };
            let inner = span.text.strip_prefix(prefix).unwrap_or(&span.text);
            let inner = inner.strip_suffix("*/").unwrap_or(inner);
            for (offset, raw_line) in inner.split('\n').enumerate() {
                let tag_line = span
                    .start_line
                    .saturating_add(u32::try_from(offset).unwrap_or(u32::MAX));
                let trimmed = raw_line.trim_end_matches('\r').trim();
                let content = trimmed.trim_start_matches('*').trim();
                on_line(tag_line, content);
            }
        }
    }
}

fn parse_directive_line(
    block: &CommentBlock,
    hint: TagAttachmentHint,
    dimensions: &BTreeSet<String>,
    tag_line: u32,
    content: &str,
    output: &mut ParseOutput,
) {
    let Some(after_at) = content.strip_prefix('@') else {
        return;
    };
    let (dimension, rest) = match after_at.split_once(char::is_whitespace) {
        Some((dim, tail)) => (dim, tail.trim()),
        None => (after_at, ""),
    };
    if !dimensions.contains(dimension) {
        return;
    }
    if rest.is_empty() {
        output.errors.push(TagParseError {
            tag_line,
            dimension: dimension.to_string(),
            detail: "missing tag value".to_string(),
        });
        return;
    }
    if rest.starts_with('[') {
        parse_value_list(block, hint, tag_line, dimension, rest, output);
    } else {
        parse_single_value(block, hint, tag_line, dimension, rest, output);
    }
}

fn parse_value_list(
    block: &CommentBlock,
    hint: TagAttachmentHint,
    tag_line: u32,
    dimension: &str,
    rest: &str,
    output: &mut ParseOutput,
) {
    let Some(inner) = rest.strip_prefix('[').and_then(|s| s.strip_suffix(']')) else {
        let detail = if rest.contains(']') {
            "unexpected trailing text after ']'"
        } else {
            "unclosed '[' in tag value list"
        };
        output.errors.push(TagParseError {
            tag_line,
            dimension: dimension.to_string(),
            detail: detail.to_string(),
        });
        return;
    };
    let inner = inner.trim();
    if inner.is_empty() {
        output.errors.push(TagParseError {
            tag_line,
            dimension: dimension.to_string(),
            detail: "empty tag value list '[]'".to_string(),
        });
        return;
    }
    let mut value_index = 0;
    for part in inner.split(',') {
        let slug = part.trim();
        if slug.is_empty() {
            output.errors.push(TagParseError {
                tag_line,
                dimension: dimension.to_string(),
                detail: "empty item in tag value list".to_string(),
            });
        } else if !is_valid_slug(slug) {
            output.errors.push(TagParseError {
                tag_line,
                dimension: dimension.to_string(),
                detail: format!("invalid tag slug '{slug}'"),
            });
        } else {
            output.tags.push(make_tag(
                block,
                hint,
                tag_line,
                dimension,
                slug,
                value_index,
            ));
            value_index += 1;
        }
    }
}

fn parse_single_value(
    block: &CommentBlock,
    hint: TagAttachmentHint,
    tag_line: u32,
    dimension: &str,
    rest: &str,
    output: &mut ParseOutput,
) {
    if rest.contains(char::is_whitespace) {
        output.errors.push(TagParseError {
            tag_line,
            dimension: dimension.to_string(),
            detail: format!("unexpected trailing text after tag value '{rest}'"),
        });
    } else if !is_valid_slug(rest) {
        output.errors.push(TagParseError {
            tag_line,
            dimension: dimension.to_string(),
            detail: format!("invalid tag slug '{rest}'"),
        });
    } else {
        output
            .tags
            .push(make_tag(block, hint, tag_line, dimension, rest, 0));
    }
}

fn make_tag(
    block: &CommentBlock,
    hint: TagAttachmentHint,
    tag_line: u32,
    dimension: &str,
    value: &str,
    value_index: usize,
) -> ParsedTag {
    ParsedTag {
        dimension: dimension.to_string(),
        value: value.to_string(),
        tag_line,
        value_index,
        hint,
        block_start_line: block.start_line,
        block_end_line: block.end_line,
        next_code_line: block.next_code_line,
        trailing_block_end_col: block.trailing_block_end_col,
    }
}
