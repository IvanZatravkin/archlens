//! Attach parsed comment tags to declarations, members, files, or record them unattached.

use std::collections::HashMap;

use archlens_types::{EngineEntity, EngineLocation};

use super::lex::{LexedFile, TagLanguage, split_lines};
use super::parse::{ParsedTag, TagAttachmentHint};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum TargetKind {
    Declaration,
    Member,
    File,
    Unattached,
}

impl TargetKind {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Declaration => "declaration",
            Self::Member => "member",
            Self::File => "file",
            Self::Unattached => "unattached",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct AttachedTag {
    pub tag: ParsedTag,
    pub target_kind: TargetKind,
    pub join_key: Option<String>,
    pub symbol: Option<String>,
    pub exported: Option<bool>,
    pub location: EngineLocation,
}

#[derive(Clone, Debug, Default)]
pub(super) struct AttachmentResult {
    pub attached: Vec<AttachedTag>,
    pub unattached_details: Vec<(u32, String)>,
}

/// Per-file lookup of module, declaration, and member entities from `capture.code`.
pub(super) struct FileCodeIndex<'a> {
    pub module_id: Option<&'a str>,
    pub declarations: Vec<&'a EngineEntity>,
    pub members: Vec<&'a EngineEntity>,
}

/// Group code entities by file path for tag attachment.
pub(super) fn build_file_index<'a>(
    code_entities: impl IntoIterator<Item = &'a EngineEntity>,
) -> HashMap<String, FileCodeIndex<'a>> {
    let mut map: HashMap<String, FileCodeIndex<'a>> = HashMap::new();
    for entity in code_entities {
        let entry = map
            .entry(entity.location.file.clone())
            .or_insert_with(|| FileCodeIndex {
                module_id: None,
                declarations: Vec::new(),
                members: Vec::new(),
            });
        match entity.kind.as_str() {
            "module" => {
                if entry.module_id.is_none() {
                    entry.module_id = Some(entity.id.as_str());
                }
            }
            "declaration" => entry.declarations.push(entity),
            "member" => entry.members.push(entity),
            _ => {}
        }
    }
    for entry in map.values_mut() {
        entry
            .declarations
            .sort_by_key(|e| (e.location.line, e.location.column));
        entry
            .members
            .sort_by_key(|e| (e.location.line, e.location.column));
    }
    map
}

/// Attach parsed tags from one file to declarations, members, the file module, or unattached gaps.
pub(super) fn attach_tags(
    file: &str,
    source: &str,
    lexed: &LexedFile,
    tags: Vec<ParsedTag>,
    index: Option<&FileCodeIndex<'_>>,
) -> AttachmentResult {
    let mut result = AttachmentResult::default();
    let mut masked_lines: Option<Vec<String>> = None;
    let bare_loc = |line| EngineLocation {
        file: file.into(),
        line,
        column: 1,
        end_line: None,
        end_column: None,
    };
    for tag in tags {
        if tag.hint == TagAttachmentHint::File {
            let join_key = index.and_then(|i| i.module_id).map(str::to_owned);
            if join_key.is_none() {
                let line = tag.tag_line;
                result.unattached_details.push((
                    line,
                    format!(
                        "File-level @{} tag at {file}:{line} has no collected module entity.",
                        tag.dimension
                    ),
                ));
            }
            result.attached.push(AttachedTag {
                tag,
                target_kind: TargetKind::File,
                join_key,
                symbol: None,
                exported: None,
                location: bare_loc(1),
            });
            continue;
        }
        // When code follows `*/` on the same line, match only on that line at or after `end_col`.
        let matched = if let Some(end_col) = tag.trailing_block_end_col {
            index.and_then(|i| {
                find_entity(i, |e| {
                    e.location.line == tag.block_end_line && e.location.column >= end_col
                })
            })
        } else {
            let masked = masked_lines.get_or_insert_with(|| {
                mask_comments(source, &lexed.comment_ranges, lexed.language)
            });
            find_target_span(lexed, masked, tag.block_end_line).and_then(|(first, anchor)| {
                index.and_then(|i| find_entity(i, |e| (first..=anchor).contains(&e.location.line)))
            })
        };
        if let Some((target_kind, entity)) = matched {
            result.attached.push(AttachedTag {
                tag,
                target_kind,
                join_key: Some(entity.id.clone()),
                symbol: entity.name.clone(),
                exported: entity.exported,
                location: entity.location.clone(),
            });
        } else {
            let line = tag.tag_line;
            result.unattached_details.push((
                line,
                format!(
                    "Unattached @{} tag at {file}:{line} has no matching declaration below.",
                    tag.dimension
                ),
            ));
            result.attached.push(AttachedTag {
                tag,
                target_kind: TargetKind::Unattached,
                join_key: None,
                symbol: None,
                exported: None,
                location: bare_loc(line),
            });
        }
    }
    result
}

fn mask_comments(source: &str, ranges: &[(usize, usize)], language: TagLanguage) -> Vec<String> {
    let is_ts = language == TagLanguage::TypeScript;
    let mut bytes = source.as_bytes().to_vec();
    for &(start, end) in ranges {
        let hi = end.min(bytes.len());
        let mut i = start.min(hi);
        while i < hi {
            if matches!(bytes[i], b'\n' | b'\r') {
                i += 1;
                continue;
            }
            if is_ts
                && i + 3 <= hi
                && matches!(bytes.get(i..i + 3), Some([0xE2, 0x80, 0xA8 | 0xA9]))
            {
                i += 3;
                continue;
            }
            bytes[i] = b' ';
            i += 1;
        }
    }
    let masked = String::from_utf8(bytes).unwrap_or_default();
    split_lines(&masked, language)
}

fn find_entity<'a>(
    index: &FileCodeIndex<'a>,
    matches: impl Fn(&EngineEntity) -> bool,
) -> Option<(TargetKind, &'a EngineEntity)> {
    let decl = index
        .declarations
        .iter()
        .copied()
        .find(|e| matches(e))
        .map(|e| (TargetKind::Declaration, e));
    let member = index
        .members
        .iter()
        .copied()
        .find(|e| matches(e))
        .map(|e| (TargetKind::Member, e));
    [decl, member]
        .into_iter()
        .flatten()
        .min_by_key(|(kind, e)| {
            (
                e.location.line,
                e.location.column,
                u8::from(*kind != TargetKind::Declaration),
            )
        })
}

#[derive(Default)]
struct ScanState {
    first_code_line: Option<u32>,
    paren_depth: usize,
    bracket_depth: usize,
    in_string: Option<u8>,
}

enum LineOutcome {
    CommentOnly,
    AttributeOrModifier,
    Code,
}

fn find_target_span(
    lexed: &LexedFile,
    masked_lines: &[String],
    block_end_line: u32,
) -> Option<(u32, u32)> {
    let mut state = ScanState::default();
    let mut line_no = block_end_line.saturating_add(1);
    while let Some(idx) = line_no.checked_sub(1).map(|i| i as usize) {
        let Some(raw) = lexed.lines.get(idx) else {
            break;
        };
        // Never cross a blank line when attaching a tag to a declaration below.
        if raw.trim().is_empty() {
            return None;
        }
        let masked = masked_lines.get(idx).map_or("", String::as_str);
        match scan_line(masked, &mut state, lexed.language) {
            LineOutcome::CommentOnly => {}
            LineOutcome::AttributeOrModifier => {
                if state.first_code_line.is_none() {
                    state.first_code_line = Some(line_no);
                }
            }
            LineOutcome::Code => {
                let first = state.first_code_line.unwrap_or(line_no);
                return Some((first, line_no));
            }
        }
        line_no = line_no.saturating_add(1);
    }
    None
}

fn scan_line(line: &str, state: &mut ScanState, lang: TagLanguage) -> LineOutcome {
    let bytes = line.as_bytes();
    let mut i = 0usize;
    let mut saw_non_comment = false;
    let mut saw_decl_code = false;

    while i < bytes.len() {
        if let Some(quote) = state.in_string {
            if bytes[i] == b'\\' && i + 1 < bytes.len() {
                i += 2;
                continue;
            }
            if bytes[i] == quote {
                state.in_string = None;
            }
            i += 1;
            continue;
        }
        if state.bracket_depth > 0 || state.paren_depth > 0 {
            saw_non_comment = true;
            match bytes[i] {
                b'"' => state.in_string = Some(b'"'),
                b'`' if lang == TagLanguage::TypeScript => state.in_string = Some(b'`'),
                b'\'' if lang == TagLanguage::TypeScript => state.in_string = Some(b'\''),
                b'\'' if lang == TagLanguage::Rust => {
                    if let Some(end) = rust_char_literal_end(bytes, i) {
                        i = end;
                        continue;
                    }
                }
                b'(' => state.paren_depth += 1,
                b')' => state.paren_depth = state.paren_depth.saturating_sub(1),
                b'[' => state.bracket_depth += 1,
                b']' => state.bracket_depth = state.bracket_depth.saturating_sub(1),
                _ => {}
            }
            i += 1;
            continue;
        }
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        saw_non_comment = true;
        if lang == TagLanguage::Rust && bytes.get(i..i + 2) == Some(b"#[") {
            state.bracket_depth = 1;
            i += 2;
            continue;
        }
        if matches!(lang, TagLanguage::TypeScript | TagLanguage::Wgsl) && bytes[i] == b'@' {
            if let Some(next_i) = consume_at_prefix(bytes, i, lang, state) {
                i = next_i;
                continue;
            }
            saw_decl_code = true;
            break;
        }
        if is_standalone_modifier_tail(&line[i..]) {
            break;
        }
        saw_decl_code = true;
        break;
    }

    if saw_decl_code {
        LineOutcome::Code
    } else if saw_non_comment {
        LineOutcome::AttributeOrModifier
    } else {
        LineOutcome::CommentOnly
    }
}

fn rust_char_literal_end(bytes: &[u8], start: usize) -> Option<usize> {
    let mut i = start + 1;
    if bytes.get(i) == Some(&b'\\') {
        i += 1;
        if bytes.get(i) == Some(&b'u') && bytes.get(i + 1) == Some(&b'{') {
            i += 2;
            while i < bytes.len() && bytes[i] != b'}' {
                i += 1;
            }
            i += 1;
        } else {
            i += 1;
        }
    } else if i < bytes.len() {
        i += 1;
    }
    (bytes.get(i) == Some(&b'\'')).then_some(i + 1)
}

fn consume_at_prefix(
    bytes: &[u8],
    start: usize,
    lang: TagLanguage,
    state: &mut ScanState,
) -> Option<usize> {
    let mut i = start + 1;
    let first = *bytes.get(i)?;
    if !(first.is_ascii_alphabetic()
        || first == b'_'
        || (lang == TagLanguage::TypeScript && first == b'$'))
    {
        return None;
    }
    i += 1;
    while i < bytes.len() {
        let b = bytes[i];
        let ok = b.is_ascii_alphanumeric()
            || b == b'_'
            || (lang == TagLanguage::TypeScript && (b == b'$' || b == b'.'));
        if !ok {
            break;
        }
        i += 1;
    }
    if lang == TagLanguage::Wgsl {
        let ident = std::str::from_utf8(&bytes[start + 1..i]).ok()?;
        if !matches!(
            ident,
            "vertex" | "fragment" | "compute" | "workgroup_size" | "must_use"
        ) {
            return None;
        }
    }
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    if bytes.get(i) == Some(&b'(') {
        state.paren_depth = 1;
        i += 1;
    }
    Some(i)
}

fn is_standalone_modifier_tail(tail: &str) -> bool {
    matches!(
        tail.trim(),
        "export" | "export default" | "declare" | "pub" | "async" | "unsafe"
    )
}
