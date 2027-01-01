//! Comment span extraction backed by `archlens-tsrs`, `archlens-lang-rust`, and a WGSL scanner.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum TagLanguage {
    TypeScript,
    Rust,
    Wgsl,
}

impl TagLanguage {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::TypeScript => "typescript",
            Self::Rust => "rust",
            Self::Wgsl => "wgsl",
        }
    }
}

/// Detect the supported tag language from a repository-relative file path.
pub(super) fn language_for_path(path: &str) -> Option<TagLanguage> {
    let (stem, ext) = path.rsplit(['/', '\\']).next()?.rsplit_once('.')?;
    if stem.is_empty() {
        return None;
    }
    match ext.to_ascii_lowercase().as_str() {
        "ts" | "tsx" | "mts" | "cts" | "js" | "jsx" | "mjs" | "cjs" => {
            Some(TagLanguage::TypeScript)
        }
        "rs" => Some(TagLanguage::Rust),
        "wgsl" => Some(TagLanguage::Wgsl),
        _ => None,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum CommentKind {
    Line,
    DocLine,
    InnerDocLine,
    Block,
    InnerDocBlock,
}

impl CommentKind {
    fn is_inner_doc(self) -> bool {
        matches!(self, Self::InnerDocLine | Self::InnerDocBlock)
    }

    fn is_block(self) -> bool {
        matches!(self, Self::Block | Self::InnerDocBlock)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct CommentSpan {
    pub kind: CommentKind,
    /// 1-based line where the comment begins.
    pub start_line: u32,
    /// 1-based line where the comment ends (inclusive).
    pub end_line: u32,
    /// 1-based UTF-16 column where the comment begins.
    pub start_col: u32,
    /// 1-based UTF-16 column immediately after the comment ends.
    pub end_col: u32,
    /// Raw comment text including delimiters.
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct CommentBlock {
    pub spans: Vec<CommentSpan>,
    /// 1-based line where the block begins.
    pub start_line: u32,
    /// 1-based line where the block ends (inclusive).
    pub end_line: u32,
    /// True for Rust `//!` or `/*!` inner doc comment blocks.
    pub is_inner_doc: bool,
    /// True when only whitespace, shebang, or earlier comments precede this block.
    pub at_top: bool,
    /// True when at least one blank line separates this block from the next non-blank line.
    pub blank_line_after: bool,
    /// 1-based line of the first non-trivia line after this block, if any.
    pub next_code_line: Option<u32>,
    /// Trimmed text of the first non-trivia line after this block, if any.
    pub next_code_text: Option<String>,
    /// When the block ends with `/* ... */` and non-whitespace follows on `end_line`, its 1-based UTF-16 end column.
    pub trailing_block_end_col: Option<u32>,
}

/// Source lines paired with grouped comment blocks and raw comment byte ranges for one file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct LexedFile {
    pub language: TagLanguage,
    pub blocks: Vec<CommentBlock>,
    /// 1-based line texts (`lines[line - 1]` is the raw line without trailing newline).
    pub lines: Vec<String>,
    /// Sorted, non-overlapping UTF-8 byte ranges for every comment in the file.
    pub comment_ranges: Vec<(usize, usize)>,
}

#[derive(Clone, Copy)]
struct RawComment {
    start_byte: usize,
    end_byte: usize,
    kind: CommentKind,
}

type IndexedSpan = (CommentSpan, bool, usize);

fn is_line_break_char(ch: char, is_ts: bool) -> bool {
    ch == '\n' || ch == '\r' || (is_ts && matches!(ch, '\u{2028}' | '\u{2029}'))
}

/// Split source text on language line terminators (`\r\n` once, `\r`, `\n`, plus U+2028/U+2029 for TS).
pub(super) fn split_lines(source: &str, language: TagLanguage) -> Vec<String> {
    let is_ts = language == TagLanguage::TypeScript;
    let mut lines = Vec::new();
    let mut start = 0usize;
    let mut iter = source.char_indices().peekable();
    while let Some((idx, ch)) = iter.next() {
        if is_line_break_char(ch, is_ts) {
            lines.push(source[start..idx].to_string());
            if ch == '\r' && iter.peek().is_some_and(|&(_, next)| next == '\n') {
                iter.next();
            }
            start = iter.peek().map_or(source.len(), |&(next_idx, _)| next_idx);
        }
    }
    lines.push(source[start..].to_string());
    lines
}

/// Extract comment blocks for a file whose tag language is already known.
pub(super) fn lex_file_for(
    path: &str,
    language: TagLanguage,
    source: &str,
) -> Result<LexedFile, String> {
    let raw = match language {
        TagLanguage::TypeScript => archlens_tsrs::extract_ts_comments(source, path)?
            .into_iter()
            .map(|c| RawComment {
                start_byte: c.start_byte,
                end_byte: c.end_byte,
                kind: if c.is_block {
                    CommentKind::Block
                } else {
                    CommentKind::Line
                },
            })
            .collect(),
        TagLanguage::Rust => archlens_lang_rust::extract_rust_comments(source)?
            .into_iter()
            .map(|c| RawComment {
                start_byte: c.start_byte,
                end_byte: c.end_byte,
                kind: match (c.is_block, c.is_inner_doc, c.is_outer_doc) {
                    (true, true, _) => CommentKind::InnerDocBlock,
                    (true, false, _) => CommentKind::Block,
                    (false, true, _) => CommentKind::InnerDocLine,
                    (false, false, true) => CommentKind::DocLine,
                    (false, false, false) => CommentKind::Line,
                },
            })
            .collect(),
        TagLanguage::Wgsl => scan_wgsl_comments(source),
    };
    let lines = split_lines(source, language);
    let comment_ranges = raw.iter().map(|r| (r.start_byte, r.end_byte)).collect();
    let (indexed, anchors) = build_spans_and_anchors(source, language, &raw);
    let blocks = group_blocks(indexed, &anchors, &lines);
    Ok(LexedFile {
        language,
        blocks,
        lines,
        comment_ranges,
    })
}

#[cfg(test)]
pub(super) fn lex_file(path: &str, source: &str) -> Option<LexedFile> {
    let language = language_for_path(path)?;
    Some(lex_file_for(path, language, source).expect("lex_file"))
}

/// Minimal WGSL comment byte scanner supporting `//` and nested `/* ... */`.
fn scan_wgsl_comments(source: &str) -> Vec<RawComment> {
    let bytes = source.as_bytes();
    let (mut i, mut out) = (0usize, Vec::new());
    while i + 1 < bytes.len() {
        if bytes[i] == b'/' && bytes[i + 1] == b'/' {
            let start = i;
            i += 2;
            while i < bytes.len() && !matches!(bytes[i], b'\n' | b'\r') {
                i += 1;
            }
            out.push(RawComment {
                start_byte: start,
                end_byte: i,
                kind: CommentKind::Line,
            });
        } else if bytes[i] == b'/' && bytes[i + 1] == b'*' {
            let (start, mut depth) = (i, 1usize);
            i += 2;
            while i + 1 < bytes.len() && depth > 0 {
                if bytes[i] == b'/' && bytes[i + 1] == b'*' {
                    (depth, i) = (depth + 1, i + 2);
                } else if bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    (depth, i) = (depth - 1, i + 2);
                } else {
                    i += 1;
                }
            }
            let end = if depth > 0 { bytes.len() } else { i };
            i = end;
            out.push(RawComment {
                start_byte: start,
                end_byte: end,
                kind: CommentKind::Block,
            });
        } else {
            i += 1;
        }
    }
    out
}

fn is_rust_shebang(rest: &str) -> bool {
    let Some(after) = rest.strip_prefix("#!") else {
        return false;
    };
    let bytes = after.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i].is_ascii_whitespace() {
            i += 1;
        } else if bytes[i..].starts_with(b"//") {
            i += 2;
            while i < bytes.len() && !matches!(bytes[i], b'\n' | b'\r') {
                i += 1;
            }
        } else if bytes[i..].starts_with(b"/*") {
            let mut depth = 1usize;
            i += 2;
            while i + 1 < bytes.len() && depth > 0 {
                if bytes[i..].starts_with(b"/*") {
                    (depth, i) = (depth + 1, i + 2);
                } else if bytes[i..].starts_with(b"*/") {
                    (depth, i) = (depth - 1, i + 2);
                } else {
                    i += 1;
                }
            }
            if depth > 0 {
                return false;
            }
        } else {
            return bytes[i] != b'[';
        }
    }
    true
}

fn line_prefix_len(slice: &str, is_ts: bool) -> usize {
    slice
        .char_indices()
        .find(|&(_, ch)| is_line_break_char(ch, is_ts))
        .map_or(slice.len(), |(idx, _)| idx)
}

fn build_spans_and_anchors(
    source: &str,
    language: TagLanguage,
    raw: &[RawComment],
) -> (Vec<IndexedSpan>, Vec<u32>) {
    let is_ts = language == TagLanguage::TypeScript;
    let mut pos = 0usize;
    let (mut line, mut col_u16) = (1u32, 1u32);
    let (mut line_has_code, mut after_comment) = (false, false);
    let mut anchors = Vec::new();
    let mut indexed = Vec::with_capacity(raw.len());

    if source.starts_with('\u{FEFF}') {
        pos = '\u{FEFF}'.len_utf8();
    }
    let after_bom = &source[pos..];
    let has_shebang = match language {
        TagLanguage::TypeScript => pos == 0 && after_bom.starts_with("#!"),
        TagLanguage::Rust => is_rust_shebang(after_bom),
        TagLanguage::Wgsl => false,
    };
    if has_shebang {
        let shebang_len = line_prefix_len(after_bom, is_ts);
        col_u16 = col_u16.saturating_add(after_bom[..shebang_len].encode_utf16().count() as u32);
        pos += shebang_len;
    }

    let advance_text = |slice: &str,
                        track_code: bool,
                        line: &mut u32,
                        col_u16: &mut u32,
                        line_has_code: &mut bool,
                        after_comment: &mut bool,
                        anchors: &mut Vec<u32>| {
        let mut iter = slice.chars().peekable();
        while let Some(ch) = iter.next() {
            if is_line_break_char(ch, is_ts) {
                if ch == '\r' && iter.peek() == Some(&'\n') {
                    iter.next();
                }
                *line = line.saturating_add(1);
                *col_u16 = 1;
                *line_has_code = false;
            } else {
                *col_u16 = col_u16.saturating_add(ch.len_utf16() as u32);
                if track_code && !ch.is_whitespace() {
                    if !*line_has_code || *after_comment {
                        anchors.push(*line);
                    }
                    *line_has_code = true;
                    *after_comment = false;
                }
            }
        }
    };

    for rc in raw {
        if rc.end_byte <= pos {
            continue;
        }
        if rc.start_byte > pos {
            advance_text(
                &source[pos..rc.start_byte],
                true,
                &mut line,
                &mut col_u16,
                &mut line_has_code,
                &mut after_comment,
                &mut anchors,
            );
        }
        let (start_line, start_col, before, code_idx) =
            (line, col_u16, line_has_code, anchors.len());
        let text = &source[rc.start_byte..rc.end_byte];
        advance_text(
            text,
            false,
            &mut line,
            &mut col_u16,
            &mut line_has_code,
            &mut after_comment,
            &mut anchors,
        );
        pos = rc.end_byte;
        after_comment = true;
        indexed.push((
            CommentSpan {
                kind: rc.kind,
                start_line,
                end_line: line,
                start_col,
                end_col: col_u16,
                text: text.to_string(),
            },
            before,
            code_idx,
        ));
    }

    if pos < source.len() {
        advance_text(
            &source[pos..],
            true,
            &mut line,
            &mut col_u16,
            &mut line_has_code,
            &mut after_comment,
            &mut anchors,
        );
    }
    (indexed, anchors)
}

fn group_blocks(indexed: Vec<IndexedSpan>, anchors: &[u32], lines: &[String]) -> Vec<CommentBlock> {
    let eof = lines
        .len()
        .saturating_sub(usize::from(lines.last().is_some_and(String::is_empty)));
    let (mut blocks, mut iter) = (Vec::new(), indexed.into_iter().peekable());
    while let Some(first) = iter.next() {
        let (start_line, at_top) = (first.0.start_line, first.2 == 0);
        let is_inner_doc = first.0.kind.is_inner_doc();
        let (mut prev_inline, mut last_code, mut end_line) = (first.1, first.2, first.0.end_line);
        let mut spans = vec![first.0];
        // Keep Rust `//!`/`/*!` inner doc blocks separate from adjacent `///`/`/**`/`//` blocks.
        while let Some(n) = iter.next_if(|n| {
            !prev_inline
                && !n.1
                && last_code == n.2
                && n.0.start_line <= end_line.saturating_add(1)
                && n.0.kind.is_inner_doc() == is_inner_doc
        }) {
            (prev_inline, last_code, end_line) = (n.1, n.2, n.0.end_line);
            spans.push(n.0);
        }
        let next_code_line = anchors.get(last_code).copied();
        let trailing_block_end_col = spans
            .last()
            .filter(|s| s.kind.is_block() && next_code_line == Some(end_line))
            .map(|s| s.end_col);
        let next_code_text = next_code_line
            .and_then(|l| lines.get(l as usize - 1))
            .map(|s| s.trim().into());
        let scan_end = next_code_line.map_or(eof, |l| (l as usize - 1).min(lines.len()));
        let blank_line_after = lines[(end_line as usize).min(scan_end)..scan_end]
            .iter()
            .any(|l| l.trim().is_empty());
        blocks.push(CommentBlock {
            spans,
            start_line,
            end_line,
            is_inner_doc,
            at_top,
            blank_line_after,
            next_code_line,
            next_code_text,
            trailing_block_end_col,
        });
    }
    blocks
}
