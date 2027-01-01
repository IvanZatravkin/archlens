use archlens_types::ts::Span;

// @topic utf16-text-slicing
pub fn slice_utf16(text: &str, start_u16: u32, end_u16: u32) -> &str {
    let mut u16_pos = 0u32;
    let mut byte_start = None;
    let mut byte_end = None;
    for (byte_idx, ch) in text.char_indices() {
        if byte_start.is_none() && u16_pos >= start_u16 {
            byte_start = Some(byte_idx);
        }
        if byte_end.is_none() && u16_pos >= end_u16 {
            byte_end = Some(byte_idx);
            break;
        }
        u16_pos += ch.len_utf16() as u32;
    }
    let start = byte_start.unwrap_or(text.len());
    let end = byte_end.unwrap_or(text.len()).max(start);
    &text[start..end]
}

// @topic [utf16-text-slicing, line-offset-indexing]
/// Maps UTF-8 byte offsets in a source file to UTF-16 code-unit offsets and 1-based line/column.
/// Uses an O(1) fast path for ASCII files.
#[derive(Clone, Debug)]
pub struct Utf16Index {
    is_ascii: bool,
    /// Sorted list of `(byte_offset_after_char, cumulative_byte_minus_utf16_delta)` for non-ASCII chars.
    deltas: Vec<(u32, u32)>,
    /// UTF-16 code-unit offsets of the start of each line (0-indexed line -> start UTF-16 offset).
    line_starts_u16: Vec<u32>,
    text_len_u16: u32,
}

impl Utf16Index {
    pub fn new(text: &str) -> Self {
        let is_ascii = text.is_ascii();
        let mut deltas = Vec::new();
        let mut line_starts_u16 = vec![0u32];

        if is_ascii {
            let bytes = text.as_bytes();
            let mut i = 0usize;
            while i < bytes.len() {
                match bytes[i] {
                    b'\r' => {
                        if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                            i += 2;
                        } else {
                            i += 1;
                        }
                        line_starts_u16.push(i as u32);
                    }
                    b'\n' => {
                        i += 1;
                        line_starts_u16.push(i as u32);
                    }
                    _ => i += 1,
                }
            }
            return Self {
                is_ascii: true,
                deltas,
                line_starts_u16,
                text_len_u16: bytes.len() as u32,
            };
        }

        let mut delta = 0u32;
        let mut u16_pos = 0u32;
        let mut chars = text.char_indices().peekable();
        while let Some((idx, ch)) = chars.next() {
            let b = ch.len_utf8() as u32;
            let u = ch.len_utf16() as u32;
            if b != u {
                delta += b - u;
                deltas.push((idx as u32 + b, delta));
            }
            u16_pos += u;
            match ch {
                '\r' => {
                    if let Some(&(next_idx, '\n')) = chars.peek() {
                        chars.next();
                        let _ = next_idx;
                        u16_pos += 1;
                    }
                    line_starts_u16.push(u16_pos);
                }
                '\n' | '\u{2028}' | '\u{2029}' => {
                    line_starts_u16.push(u16_pos);
                }
                _ => {}
            }
        }
        Self {
            is_ascii: false,
            deltas,
            line_starts_u16,
            text_len_u16: u16_pos,
        }
    }

    #[inline]
    pub fn byte_to_utf16(&self, byte_off: u32) -> u32 {
        if self.is_ascii || self.deltas.is_empty() {
            return byte_off;
        }
        let idx = self.deltas.partition_point(|&(end, _)| end <= byte_off);
        if idx == 0 {
            byte_off
        } else {
            byte_off - self.deltas[idx - 1].1
        }
    }

    /// 1-based `(line, column)` for a UTF-16 code-unit offset.
    #[inline]
    pub fn line_and_col_u16(&self, u16_off: u32) -> (u32, u32) {
        let clamped = u16_off.min(self.text_len_u16);
        let idx = self
            .line_starts_u16
            .partition_point(|&start| start <= clamped)
            .saturating_sub(1);
        let line_start = self.line_starts_u16[idx];
        ((idx + 1) as u32, (clamped - line_start) + 1)
    }

    #[inline]
    pub fn lines_count(&self) -> u32 {
        self.line_starts_u16.len() as u32
    }

    #[inline]
    pub fn span(&self, file: &str, byte_start: u32, byte_end: u32) -> Span {
        let start = self.byte_to_utf16(byte_start);
        let end = self.byte_to_utf16(byte_end);
        let (line, column) = self.line_and_col_u16(start);
        let (end_line, end_column) = self.line_and_col_u16(end);
        Span {
            file: file.to_string(),
            line,
            column,
            end_line,
            end_column,
            start,
            end,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::Utf16Index;

    #[test]
    fn ascii_fast_path_and_non_ascii_surrogate_pairs() {
        let ascii = Utf16Index::new("const a = 1;\nconst b = 2;");
        assert_eq!(ascii.byte_to_utf16(13), 13);
        assert_eq!(ascii.line_and_col_u16(13), (2, 1));
        assert_eq!(ascii.lines_count(), 2);

        // 'é' = 2 UTF-8 bytes, 1 UTF-16 unit; '😀' = 4 UTF-8 bytes, 2 UTF-16 units
        let text = "const s = \"é😀\";\nexport const x = 1;";
        let idx = Utf16Index::new(text);
        let x_byte = text.find("export").unwrap() as u32;
        let expected_u16 = text[..x_byte as usize].encode_utf16().count() as u32;
        assert_eq!(idx.byte_to_utf16(x_byte), expected_u16);
        assert_eq!(idx.line_and_col_u16(expected_u16), (2, 1));
    }
}
