use archlens_runtime::runtime::line_index::{index_for_offset, line_starts};

pub(super) struct LineTable {
    starts: Vec<usize>,
    line_lengths: Vec<usize>,
    utf16_len: usize,
    code_spans: Vec<Option<(usize, usize)>>,
}

fn is_structural_line(trimmed: &str) -> bool {
    trimmed.is_empty()
        || trimmed.starts_with("//")
        || trimmed.starts_with("/*")
        || trimmed.starts_with('*')
        || trimmed.starts_with("*/")
        || matches!(
            trimmed,
            "{" | "}"
                | "};"
                | "},"
                | ");"
                | "),"
                | "});"
                | "}),"
                | "];"
                | "],"
                | "else {"
                | "} else {"
                | "} else"
                | "try {"
                | "} finally {"
                | "finally {"
                | "do {"
                | "'use strict';"
                | "\"use strict\";"
        )
}

fn line_code_span(line: &str, base: usize, in_block: &mut bool) -> Option<(usize, usize)> {
    let bytes = line.as_bytes();
    let mut start = None;
    let mut end = bytes.len();
    let mut quote = None;
    let mut escaped = false;
    let mut i = 0;
    while i < bytes.len() {
        if *in_block {
            if bytes.get(i..i + 2) == Some(b"*/") {
                *in_block = false;
                i += 2;
            } else {
                i += 1;
            }
        } else if let Some(delimiter) = quote {
            if escaped {
                escaped = false;
            } else if bytes[i] == b'\\' {
                escaped = true;
            } else if bytes[i] == delimiter {
                quote = None;
            }
            i += 1;
        } else if bytes.get(i..i + 2) == Some(b"//") {
            end = i;
            break;
        } else if bytes.get(i..i + 2) == Some(b"/*") {
            *in_block = true;
            i += 2;
        } else {
            if !bytes[i].is_ascii_whitespace() {
                start.get_or_insert(i);
            }
            if matches!(bytes[i], b'\'' | b'"' | b'`') {
                quote = Some(bytes[i]);
            }
            i += 1;
        }
    }
    let start = start?;
    let raw = &line[start..end];
    let trimmed = raw.trim_end();
    if is_structural_line(trimmed) {
        return None;
    }
    let body = trimmed.trim_end_matches(';').trim_end();
    if body.is_empty() {
        return None;
    }
    let start_offset = base + line[..start].encode_utf16().count();
    let end_offset = base + line[..start + body.len()].encode_utf16().count();
    (start_offset < end_offset).then_some((start_offset, end_offset))
}

impl LineTable {
    pub(super) fn build(text: &str) -> Self {
        let starts = line_starts(text);
        let utf16_len = text.encode_utf16().count();
        let mut line_lengths = Vec::with_capacity(starts.len());
        let mut code_spans = Vec::with_capacity(starts.len());
        let mut in_block = false;
        for (i, line) in text.split('\n').enumerate() {
            let line = line.strip_suffix('\r').unwrap_or(line);
            let base = starts.get(i).copied().unwrap_or(utf16_len);
            line_lengths.push(line.encode_utf16().count());
            code_spans.push(line_code_span(line, base, &mut in_block));
        }
        Self {
            starts,
            line_lengths,
            utf16_len,
            code_spans,
        }
    }

    pub(super) fn len(&self) -> usize {
        self.utf16_len
    }

    pub(super) fn line_col(&self, offset: usize) -> Option<(u32, u32)> {
        if offset > self.utf16_len {
            return None;
        }
        let line = index_for_offset(&self.starts, offset);
        Some((
            u32::try_from(line).ok()?,
            u32::try_from(offset - self.starts[line]).ok()?,
        ))
    }

    pub(super) fn line_start(&self, line0: usize) -> Option<usize> {
        self.starts.get(line0).copied()
    }

    pub(super) fn line_len(&self, line0: usize) -> Option<usize> {
        self.line_lengths.get(line0).copied()
    }

    pub(super) fn code_span(&self, line0: usize) -> Option<(usize, usize)> {
        self.code_spans.get(line0).copied().flatten()
    }

    pub(super) fn valid_position(&self, line: u32, column0: u32) -> bool {
        let Some(line0) = line.checked_sub(1).and_then(|n| usize::try_from(n).ok()) else {
            return false;
        };
        self.line_len(line0)
            .is_some_and(|len| usize::try_from(column0).is_ok_and(|col| col <= len))
    }
}
