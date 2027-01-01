// @topic syntax-tree-extraction
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RawRustComment {
    pub start_byte: usize,
    pub end_byte: usize,
    pub is_block: bool,
    pub is_inner_doc: bool,
    pub is_outer_doc: bool,
}

// @topic syntax-tree-extraction
/// Extracts all Rust line and block comments via `tree-sitter-rust` using an iterative pre-order walk.
pub fn extract_rust_comments(source: &str) -> Result<Vec<RawRustComment>, String> {
    let Some(tree) = super::parse_tree(source) else {
        return Err("tree-sitter-rust failed to parse source".to_string());
    };
    let mut out = Vec::new();
    let bytes = source.as_bytes();
    let mut cursor = tree.walk();
    loop {
        let node = cursor.node();
        let kind = node.kind();
        let is_comment = kind == "line_comment" || kind == "block_comment";
        if is_comment {
            let range = node.byte_range();
            let mut end_byte = range.end;
            let is_block = kind == "block_comment";
            if !is_block {
                // tree-sitter-rust includes the trailing newline in LINE_DOC_CONTENT.
                while end_byte > range.start
                    && matches!(bytes.get(end_byte - 1), Some(b'\n' | b'\r'))
                {
                    end_byte -= 1;
                }
            }
            let (mut is_inner_doc, mut is_outer_doc) = (false, false);
            let mut child_cursor = node.walk();
            for child in node.named_children(&mut child_cursor) {
                match child.kind() {
                    "inner_doc_comment_marker" => is_inner_doc = true,
                    "outer_doc_comment_marker" => is_outer_doc = true,
                    _ => {}
                }
            }
            out.push(RawRustComment {
                start_byte: range.start,
                end_byte,
                is_block,
                is_inner_doc,
                is_outer_doc,
            });
        }
        if !is_comment && cursor.goto_first_child() {
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                return Ok(out);
            }
        }
    }
}

/// Blanks comments with one space per UTF-16 unit, so offsets into the result match the original.
pub(crate) fn without_comments(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = bytes.to_vec();
    let mut i = 0;
    let mut quote: u8 = 0;
    let mut raw_hashes: isize = -1;
    while i < bytes.len() {
        let b = bytes[i];
        if raw_hashes >= 0 {
            if b == b'"' {
                let h = raw_hashes as usize;
                if i + 1 + h <= bytes.len() && bytes[i + 1..i + 1 + h].iter().all(|&c| c == b'#') {
                    i += h + 1;
                    raw_hashes = -1;
                    continue;
                }
            }
            i += 1;
            continue;
        }
        if quote != 0 {
            if b == b'\\' {
                i += 2;
                continue;
            }
            if b == quote {
                quote = 0;
            }
            i += 1;
            continue;
        }
        if b == b'r' {
            let mut cursor = i + 1;
            while cursor < bytes.len() && bytes[cursor] == b'#' {
                cursor += 1;
            }
            if cursor < bytes.len() && bytes[cursor] == b'"' {
                raw_hashes = (cursor - i - 1) as isize;
                i = cursor + 1;
                continue;
            }
        }
        if b == b'"' {
            quote = b'"';
            i += 1;
            continue;
        }
        if b == b'\'' {
            if i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                quote = b'\'';
            } else if i + 2 < bytes.len() && bytes[i + 1] != b'\'' && bytes[i + 2] == b'\'' {
                i += 3;
                continue;
            }
            i += 1;
            continue;
        }
        if i + 1 < bytes.len() && b == b'/' && bytes[i + 1] == b'/' {
            while i < bytes.len() && bytes[i] != b'\n' {
                out[i] = b' ';
                i += 1;
            }
            continue;
        }
        if i + 1 < bytes.len() && b == b'/' && bytes[i + 1] == b'*' {
            let mut depth = 1usize;
            out[i] = b' ';
            out[i + 1] = b' ';
            i += 2;
            while i < bytes.len() && depth > 0 {
                if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                    depth += 1;
                    out[i] = b' ';
                    out[i + 1] = b' ';
                    i += 2;
                } else if i + 1 < bytes.len() && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    depth -= 1;
                    out[i] = b' ';
                    out[i + 1] = b' ';
                    i += 2;
                } else {
                    if bytes[i] != b'\n' {
                        out[i] = b' ';
                    }
                    i += 1;
                }
            }
            continue;
        }
        i += 1;
    }
    let mut blanked = String::with_capacity(out.len());
    for (at, ch) in value.char_indices() {
        if out[at] == b' ' && bytes[at] != b' ' {
            blanked.extend(std::iter::repeat_n(' ', ch.len_utf16()));
        } else {
            blanked.push(ch);
        }
    }
    blanked
}
