use super::super::scan::{
    char_at, is_attr_cont, is_header_keyword, is_ident_cont, is_ident_start, skip_balanced,
    skip_literal_or_comment, skip_whitespace_and_comments,
};

enum HeaderStep {
    Continue {
        next: usize,
        fn_keyword: bool,
        callable_header: bool,
    },
    Break(usize),
}

fn skip_ident(text: &str, mut i: usize) -> usize {
    while let Some((c, cl)) = char_at(text, i) {
        if is_ident_cont(c) {
            i += cl;
        } else {
            break;
        }
    }
    i
}

fn skip_attribute(text: &str, start: usize) -> Option<usize> {
    let mut i = start;
    while let Some((c, cl)) = char_at(text, i) {
        if is_attr_cont(c) {
            i += cl;
        } else {
            break;
        }
    }
    i = skip_whitespace_and_comments(text, i, false, false);
    if text.as_bytes().get(i) == Some(&b'(') {
        i = skip_balanced(text, i, b'(', b')', false, false)?;
    }
    Some(i)
}

fn advance_type_alias(text: &str, after_type: usize) -> Option<HeaderStep> {
    let mut i = skip_whitespace_and_comments(text, after_type, false, false);
    i = skip_ident(text, i);
    i = skip_whitespace_and_comments(text, i, false, false);
    if text.as_bytes().get(i) == Some(&b'<') {
        let next = skip_balanced(text, i, b'<', b'>', false, false)?;
        i = skip_whitespace_and_comments(text, next, false, false);
    }
    if text.as_bytes().get(i) == Some(&b'=') {
        Some(HeaderStep::Continue {
            next: i + 1,
            fn_keyword: false,
            callable_header: true,
        })
    } else {
        None
    }
}

fn advance_value_keyword(text: &str, after_kw: usize) -> HeaderStep {
    let lookahead = skip_whitespace_and_comments(text, after_kw, false, false);
    if text[lookahead..].starts_with("fn")
        && !char_at(text, lookahead + 2).is_some_and(|(c, _)| is_ident_cont(c))
    {
        return HeaderStep::Continue {
            next: after_kw,
            fn_keyword: false,
            callable_header: false,
        };
    }
    if char_at(text, lookahead).is_some_and(|(c, _)| is_ident_start(c)) {
        let j = skip_whitespace_and_comments(text, skip_ident(text, lookahead), false, false);
        if matches!(text.as_bytes().get(j), Some(b':' | b'=')) {
            return HeaderStep::Continue {
                next: j + 1,
                fn_keyword: false,
                callable_header: true,
            };
        }
    }
    HeaderStep::Continue {
        next: after_kw,
        fn_keyword: false,
        callable_header: true,
    }
}

fn advance_header_word(text: &str, after_word: usize, word: &str) -> Option<HeaderStep> {
    if word == "pub" {
        let mut i = skip_whitespace_and_comments(text, after_word, false, false);
        if text.as_bytes().get(i) == Some(&b'(') {
            i = skip_balanced(text, i, b'(', b')', false, false)?;
        }
        return Some(HeaderStep::Continue {
            next: i,
            fn_keyword: false,
            callable_header: false,
        });
    }
    if word == "extern" {
        let mut i = skip_whitespace_and_comments(text, after_word, false, false);
        if text.as_bytes().get(i) == Some(&b'"') {
            let next = skip_literal_or_comment(text, i, false, false);
            if next <= i {
                return None;
            }
            i = next;
        }
        return Some(HeaderStep::Continue {
            next: i,
            fn_keyword: false,
            callable_header: false,
        });
    }
    if word == "type" {
        return advance_type_alias(text, after_word);
    }
    if is_header_keyword(word) {
        if matches!(word, "const" | "let" | "var") {
            return Some(advance_value_keyword(text, after_word));
        }
        return Some(HeaderStep::Continue {
            next: after_word,
            fn_keyword: word == "fn" || word == "function",
            callable_header: true,
        });
    }
    let mut i = skip_whitespace_and_comments(text, after_word, false, false);
    if text.as_bytes().get(i) == Some(&b'<') {
        let next = skip_balanced(text, i, b'<', b'>', false, false)?;
        i = skip_whitespace_and_comments(text, next, false, false);
    }
    if text.as_bytes().get(i) == Some(&b'(') {
        return Some(HeaderStep::Break(i));
    }
    if matches!(text.as_bytes().get(i), Some(b':' | b'=')) {
        return Some(HeaderStep::Continue {
            next: i + 1,
            fn_keyword: false,
            callable_header: true,
        });
    }
    None
}

pub(super) fn scan_signature_header(text: &str) -> Option<(usize, bool, bool)> {
    let mut i = skip_whitespace_and_comments(text, 0, false, false);
    let mut has_fn_keyword = false;
    let mut has_callable_header = false;

    while i < text.len() {
        i = skip_whitespace_and_comments(text, i, false, false);
        let (ch, len) = char_at(text, i)?;

        if ch == '@' {
            i = skip_attribute(text, i + len)?;
            continue;
        }
        if ch == '<' {
            i = skip_balanced(text, i, b'<', b'>', false, false)?;
            has_callable_header = true;
            continue;
        }
        if ch == '(' {
            break;
        }
        if is_ident_start(ch) {
            let word_start = i;
            let after_word = skip_ident(text, i + len);
            let word = &text[word_start..after_word];
            match advance_header_word(text, after_word, word)? {
                HeaderStep::Continue {
                    next,
                    fn_keyword,
                    callable_header,
                } => {
                    i = next;
                    has_fn_keyword |= fn_keyword;
                    has_callable_header |= callable_header;
                }
                HeaderStep::Break(pos) => {
                    has_callable_header = true;
                    i = pos;
                    break;
                }
            }
            continue;
        }
        return None;
    }
    Some((i, has_fn_keyword, has_callable_header))
}
