use std::sync::LazyLock;

use fancy_regex::Regex;
use tree_sitter::Node;

use crate::rust::syntax::without_comments;
pub(super) use archlens_types::collapse_space;
use archlens_types::is_js_space;

use super::syntax::{Src, named_children};

pub(super) fn visibility_from(src: Src<'_>, modifier: Option<Node<'_>>) -> String {
    let private = || "private".to_string();
    let Some(modifier) = modifier else {
        return private();
    };
    let clean = collapse_space(&without_comments(src.text(modifier)));
    if clean == "pub" {
        return clean;
    }
    let inner = clean
        .strip_prefix("pub")
        .and_then(|rest| rest.trim_start().strip_prefix('('))
        .and_then(|rest| rest.strip_suffix(')'));
    let Some(inner) = inner else {
        return private();
    };
    let inner = collapse_space(
        &inner
            .split("::")
            .map(str::trim)
            .collect::<Vec<_>>()
            .join("::"),
    );
    match inner.as_str() {
        "crate" | "super" | "self" => format!("pub({inner})"),
        _ => format!(
            "pub(in {})",
            inner.strip_prefix("in ").map_or(inner.as_str(), str::trim)
        ),
    }
}

pub(super) fn visibility_of(src: Src<'_>, node: Node<'_>) -> String {
    let modifier = named_children(node)
        .into_iter()
        .find(|child| child.kind() == "visibility_modifier");
    visibility_from(src, modifier)
}

// ---- signatures

/// Removes comments outside string and char literals.
fn strip_comments(value: &str) -> String {
    let chars: Vec<char> = value.chars().collect();
    let at = |index: usize| chars.get(index).copied();
    let mut out = String::with_capacity(value.len());
    let mut index = 0;
    while index < chars.len() {
        let ch = chars[index];
        if ch == '"' {
            out.push(ch);
            index += 1;
            while let Some(current) = at(index) {
                out.push(current);
                index += 1;
                if current == '\\' {
                    out.extend(at(index));
                    index += 1;
                } else if current == '"' {
                    break;
                }
            }
            continue;
        }
        let word = |ch: char| ch.is_ascii_alphanumeric() || ch == '_';
        if matches!(ch, 'r' | 'b' | 'c') && (index == 0 || !word(chars[index - 1])) {
            let hashes = if ch == 'r' {
                Some(index + 1)
            } else {
                (at(index + 1) == Some('r')).then_some(index + 2)
            };
            if let Some(start) = hashes {
                let mut cursor = start;
                while at(cursor) == Some('#') {
                    cursor += 1;
                }
                if at(cursor) == Some('"') {
                    let count = cursor - start;
                    let end = (cursor + 1..chars.len()).find(|&end| {
                        chars[end] == '"' && (1..=count).all(|hash| at(end + hash) == Some('#'))
                    });
                    let stop = end.map_or(chars.len(), |end| end + count + 1);
                    out.extend(&chars[index..stop]);
                    index = stop;
                    continue;
                }
            }
        }
        // A char literal, not a lifetime, which would otherwise swallow comments.
        if ch == '\'' {
            if at(index + 1) == Some('\\') {
                let mut end = index + 2;
                if end < chars.len() {
                    end += 1;
                }
                while at(end).is_some_and(|c| c != '\'' && c != '\n') {
                    end += 1;
                }
                if at(end) == Some('\'') {
                    out.extend(&chars[index..=end]);
                    index = end + 1;
                    continue;
                }
            } else if !matches!(at(index + 1), None | Some('\'' | '\n'))
                && at(index + 2) == Some('\'')
            {
                out.extend(&chars[index..index + 3]);
                index += 3;
                continue;
            }
        }
        if ch == '/' && at(index + 1) == Some('/') {
            out.push(' ');
            index += 2;
            while at(index).is_some_and(|c| c != '\n') {
                index += 1;
            }
            continue;
        }
        if ch == '/' && at(index + 1) == Some('*') {
            out.push(' ');
            index += 2;
            let mut depth = 1;
            while index < chars.len() && depth > 0 {
                if chars[index] == '/' && at(index + 1) == Some('*') {
                    depth += 1;
                    index += 2;
                } else if chars[index] == '*' && at(index + 1) == Some('/') {
                    depth -= 1;
                    index += 2;
                } else {
                    index += 1;
                }
            }
            continue;
        }
        out.push(ch);
        index += 1;
    }
    out
}

pub(super) fn normalize_fragment(text: &str) -> String {
    static STEPS: LazyLock<Vec<(Regex, &str)>> = LazyLock::new(|| {
        [
            (r"\(\s+", "("),
            (r"\s+\)", ")"),
            (r"\s+,", ","),
            (r",\s*(?![)\]>])", ", "),
            (r"(?<!:)\s+:(?!:)", ":"),
            (r"(?<!:):(?!:)\s*", ": "),
            (r"(?<=\S)<\s+", "<"),
            (r",\s*>", ">"),
            (r"\s+>(?=$|\s*[,)>+])", ">"),
        ]
        .into_iter()
        .map(|(pattern, with)| (Regex::new(pattern).expect("static regex"), with))
        .collect()
    });
    let mut text = collapse_space(&strip_comments(text));
    for (regex, with) in STEPS.iter() {
        if let std::borrow::Cow::Owned(replaced) = regex.replace_all(&text, *with) {
            text = replaced;
        }
    }
    text
}

pub(super) fn signature(src: Src<'_>, node: Node<'_>) -> Option<String> {
    let parameters = normalize_fragment(src.text(node.child_by_field_name("parameters")?));
    let parameters = match parameters
        .strip_prefix('(')
        .and_then(|rest| rest.strip_suffix(')'))
    {
        Some(inner) => {
            let inner = inner.trim_end_matches(is_js_space);
            let inner = inner.strip_suffix(',').unwrap_or(inner);
            format!("({})", inner.trim_matches(is_js_space))
        }
        None => parameters,
    };
    let returned = node
        .child_by_field_name("return_type")
        .map(|node| normalize_fragment(src.text(node)))
        .filter(|returned| !returned.is_empty());
    Some(match returned {
        Some(returned) => format!("{parameters} -> {returned}"),
        None => parameters,
    })
}
