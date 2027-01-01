use tsrs_ast::{Kind, Node, SourceFileParseOptions};
use tsrs_core::arena::Region;
use tsrs_core::{P, ScriptKind, TextPos, tspath};
use tsrs_scanner::{get_shebang, skip_trivia};

// @topic ts-compiler-adapter
/// Byte range and kind of a TypeScript/TSX/JS/JSX comment extracted via `tsrs_parser`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RawTsComment {
    pub start_byte: usize,
    pub end_byte: usize,
    pub is_block: bool,
}

fn script_kind_for_path(path: &str) -> Result<ScriptKind, String> {
    let ext = path
        .rsplit(['/', '\\'])
        .next()
        .and_then(|name| name.rsplit_once('.'))
        .map(|(_, ext)| ext.to_ascii_lowercase());
    match ext.as_deref() {
        Some("ts" | "mts" | "cts") => Ok(ScriptKind::TS),
        Some("tsx") => Ok(ScriptKind::TSX),
        Some("js" | "mjs" | "cjs") => Ok(ScriptKind::JS),
        Some("jsx") => Ok(ScriptKind::JSX),
        _ => Err(format!(
            "Unsupported TypeScript/JavaScript extension for {path}"
        )),
    }
}

fn virtual_file_name(path: &str) -> String {
    let raw = format!("/{}", path.replace('\\', "/").trim_start_matches('/'));
    tspath::normalize_path(&raw)
}

fn node_byte_range(node: P<Node>) -> Option<(usize, usize)> {
    let (TextPos::Source(start), TextPos::Source(end)) = (node.pos(), node.end()) else {
        return None;
    };
    Some((start.get() as usize, end.get() as usize))
}

fn is_ts_line_break(bytes: &[u8], i: usize) -> bool {
    matches!(bytes.get(i), Some(b'\n' | b'\r'))
        || matches!(bytes.get(i..i + 3), Some([0xE2, 0x80, 0xA8 | 0xA9]))
}

fn collect_opaque_ranges(source: &str, path: &str, script_kind: ScriptKind) -> Vec<(usize, usize)> {
    let mut ranges: Vec<(usize, usize)> = Vec::new();
    {
        let region = Region::new_scratch(64 << 10);
        let _scope = region.enter();
        let file_name = virtual_file_name(path);
        let opts = SourceFileParseOptions {
            path: tspath::Path::from(file_name.as_str()),
            file_name,
            ..Default::default()
        };
        let sf = tsrs_parser::parse_source_file_owned(opts, source.to_string(), script_kind);
        let sf_text = sf.text();
        let mut stack: Vec<P<Node>> = vec![sf.as_node()];
        while let Some(node) = stack.pop() {
            if let Some((raw_start, raw_end)) = node_byte_range(node) {
                let start_opt = match node.kind() {
                    // Do not skip_trivia on JSX text; it may start with `//` or `/*`.
                    Kind::JsxText | Kind::JsxTextAllWhiteSpaces => Some(raw_start),
                    // skip_trivia preserves comments before strings and before `}` in template tokens.
                    Kind::StringLiteral
                    | Kind::NoSubstitutionTemplateLiteral
                    | Kind::TemplateHead
                    | Kind::TemplateMiddle
                    | Kind::TemplateTail
                    | Kind::RegularExpressionLiteral => {
                        Some(skip_trivia(sf_text, raw_start as u32) as usize)
                    }
                    _ => None,
                };
                if let Some(start) = start_opt {
                    let end = raw_end.min(source.len());
                    if start < end {
                        ranges.push((start, end));
                    }
                }
            }
            node.for_each_child_static(&mut |child| {
                stack.push(child);
                false
            });
        }
    }
    ranges.sort_unstable();
    ranges
}

fn scan_ts_comments(source: &str, opaque: &[(usize, usize)]) -> Vec<RawTsComment> {
    let bytes = source.as_bytes();
    let mut i = get_shebang(source).len();
    let mut oi = 0usize;
    let mut out = Vec::new();
    while i < bytes.len() {
        while oi < opaque.len() && opaque[oi].1 <= i {
            oi += 1;
        }
        if oi < opaque.len() && i >= opaque[oi].0 {
            i = opaque[oi].1;
            continue;
        }
        if bytes[i] == b'/' && i + 1 < bytes.len() {
            if bytes[i + 1] == b'/' {
                let start = i;
                i += 2;
                while i < bytes.len() && !is_ts_line_break(bytes, i) {
                    i += 1;
                }
                out.push(RawTsComment {
                    start_byte: start,
                    end_byte: i,
                    is_block: false,
                });
                continue;
            }
            if bytes[i + 1] == b'*' {
                let start = i;
                i += 2;
                while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                    i += 1;
                }
                i = if i + 1 < bytes.len() {
                    i + 2
                } else {
                    bytes.len()
                };
                out.push(RawTsComment {
                    start_byte: start,
                    end_byte: i,
                    is_block: true,
                });
                continue;
            }
        }
        i += 1;
    }
    out
}

// @topic ts-compiler-adapter
/// Extract TypeScript/TSX/JS/JSX comments by masking parser-identified opaque literals/JSX text.
pub fn extract_ts_comments(source: &str, path: &str) -> Result<Vec<RawTsComment>, String> {
    let script_kind = script_kind_for_path(path)?;
    crate::program::with_ts_stack(|| {
        crate::program::check_syntax_depth(path, source).map_err(|e| e.to_string())?;
        let opaque = collect_opaque_ranges(source, path, script_kind);
        Ok(scan_ts_comments(source, &opaque))
    })
}
