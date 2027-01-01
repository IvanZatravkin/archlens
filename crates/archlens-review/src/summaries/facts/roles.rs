use archlens_core::js::{is_js_space, js_trim, js_trim_start};

use super::paths::{
    DIRECTIVE_COMMENT_RE, MODULE_TAG_RE, ROLE_PREFIX_RE, TAG_LINE_RE, USE_DIRECTIVE_RE,
    collapse_spaces, matches_ignoring_case, strip_ignoring_case,
};

#[derive(Debug, PartialEq)]
enum Comment {
    Directive,
    Empty,
    Role(String),
}

fn clean_comment_lines(raw_lines: &[&str]) -> Comment {
    let trimmed: Vec<&str> = raw_lines.iter().map(|l| js_trim(l)).collect();
    let mut saw_directive = false;
    let mut start = 0;
    while let Some(&head) = trimmed.get(start) {
        if !head.is_empty() {
            let stripped = js_trim(strip_ignoring_case(&MODULE_TAG_RE, head));
            if !matches_ignoring_case(&DIRECTIVE_COMMENT_RE, stripped)
                && !matches_ignoring_case(&DIRECTIVE_COMMENT_RE, head)
            {
                break;
            }
            saw_directive = true;
        }
        start += 1;
    }
    let mut end = trimmed.len();
    while end > start && trimmed[end - 1].is_empty() {
        end -= 1;
    }
    let lines = &trimmed[start..end];
    if lines.is_empty() {
        return if saw_directive {
            Comment::Directive
        } else {
            Comment::Empty
        };
    }

    let first = js_trim(strip_ignoring_case(&MODULE_TAG_RE, lines[0]));
    let mut paragraph: Vec<&str> = Vec::new();
    for (index, &raw) in lines.iter().enumerate() {
        let line = if index == 0 { first } else { raw };
        if line.is_empty()
            || TAG_LINE_RE.is_match(line)
            || matches_ignoring_case(&DIRECTIVE_COMMENT_RE, line)
        {
            if !paragraph.is_empty() || !line.is_empty() {
                break;
            }
            continue;
        }
        paragraph.push(line);
    }
    let collapsed = collapse_spaces(&paragraph.join(" "));
    let joined = js_trim(strip_ignoring_case(&ROLE_PREFIX_RE, &collapsed));
    if joined.is_empty() {
        Comment::Empty
    } else {
        Comment::Role(joined.to_string())
    }
}

/// `line.replace(/^\s?/, '')`.
fn strip_one_space(line: &str) -> &str {
    line.strip_prefix(is_js_space).unwrap_or(line)
}

fn parse_block_comment(body: &str) -> Comment {
    let raw = body.strip_prefix('*').unwrap_or(body);
    let lines: Vec<&str> = raw
        .split('\n')
        .map(|l| {
            js_trim_start(l)
                .strip_prefix('*')
                .map_or(l, strip_one_space)
        })
        .collect();
    clean_comment_lines(&lines)
}

// @topic summary-tree-encoding
/// A file's short role from its leading module comment, or a sole export's doc comment, without
/// executing code.
pub fn extract_file_role(
    source_text: Option<&str>,
    sole_export_line: Option<u32>,
) -> Option<String> {
    let source_text = source_text.filter(|t| !t.is_empty())?;
    let text = source_text
        .strip_prefix('\u{feff}')
        .unwrap_or(source_text)
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    let mut i = 0;
    if text.starts_with("#!") {
        i = text.find('\n')? + 1;
    }

    while i < text.len() {
        i = text.len() - js_trim_start(&text[i..]).len();
        if i >= text.len() {
            break;
        }
        let rest = &text[i..];
        if let Some(directive) = USE_DIRECTIVE_RE.find(rest) {
            i += directive.end();
            continue;
        }
        if let Some(body) = rest.strip_prefix("/*") {
            let Some(end) = body.find("*/") else { break };
            if let Comment::Role(role) = parse_block_comment(&body[..end]) {
                return Some(role);
            }
            i += 2 + end + 2;
            continue;
        }
        if rest.starts_with("//") {
            let mut comment_lines = Vec::new();
            while i < text.len() {
                let line_end = text[i..].find('\n').map(|at| i + at);
                let line = js_trim_start(&text[i..line_end.unwrap_or(text.len())]);
                let Some(comment) = line.strip_prefix("//") else {
                    break;
                };
                comment_lines.push(strip_one_space(comment));
                i = line_end.map_or(text.len(), |end| end + 1);
            }
            if let Comment::Role(role) = clean_comment_lines(&comment_lines) {
                return Some(role);
            }
            continue;
        }
        break;
    }

    let export_line = sole_export_line.filter(|&line| line >= 2)? as usize;
    let lines: Vec<&str> = text.split('\n').collect();
    let mut last = (export_line - 2).min(lines.len() - 1);
    while js_trim(lines[last]).is_empty() || js_trim_start(lines[last]).starts_with('@') {
        last = last.checked_sub(1)?;
    }

    let end_line = js_trim(lines[last]);
    let parsed = if end_line.ends_with("*/") {
        let start = (0..=last)
            .rev()
            .find(|&k| js_trim_start(lines[k]).starts_with("/*"))?;
        let block = lines[start..=last].join("\n");
        let open = block.find("/*")?;
        let close = block.rfind("*/")?;
        if close <= open + 1 {
            return None;
        }
        // In `/*/` the two markers overlap and the body is empty.
        parse_block_comment(block.get(open + 2..close).unwrap_or(""))
    } else if end_line.starts_with("//") {
        let mut collected: Vec<&str> = lines[..=last]
            .iter()
            .rev()
            .map_while(|line| js_trim_start(line).strip_prefix("//"))
            .map(strip_one_space)
            .collect();
        collected.reverse();
        clean_comment_lines(&collected)
    } else {
        return None;
    };
    match parsed {
        Comment::Role(role) => Some(role),
        _ => None,
    }
}
