use archlens_types::is_js_space;
use tsrs_ast::Kind;
use tsrs_core::{LanguageVariant, ScriptTarget};
use tsrs_scanner::Scanner;

/// Run `tsrs_scanner::Scanner` over a borrowed string without leaking memory.
pub(crate) fn with_scanner<R>(
    text: &str,
    variant: Option<LanguageVariant>,
    f: impl FnOnce(&mut Scanner) -> R,
) -> R {
    let region = tsrs_core::arena::Region::new_scratch(16 << 10);
    let _scope = region.enter();
    let mut scanner = Scanner::new();
    scanner.set_skip_trivia(true);
    scanner.set_script_target(ScriptTarget::LATEST);
    if let Some(v) = variant {
        scanner.set_language_variant(v);
    }
    // SAFETY: `scanner` (and every slice/cache inside it) is dropped before `text`'s borrow ends,
    // `tsrs_scanner::Scanner` holds no global or thread-local references to `self.text`, and any
    // arena allocations it performs stay inside `region`, which is dropped before returning.
    let static_text: &'static str = unsafe { std::mem::transmute::<&str, &'static str>(text) };
    scanner.set_text(static_text);
    let out = f(&mut scanner);
    drop(scanner);
    out
}

// @topic ts-compiler-adapter
/// Compact empty tuple line-breaks (`[\n]` -> `[]`) matching `arch-engine`'s `compactEmptyTuples`.
pub fn compact_empty_tuples(text: &str) -> String {
    if !text.contains('[') || (!text.contains('\n') && !text.contains('\r')) {
        return text.to_string();
    }
    let mut gaps: Vec<(usize, usize)> = with_scanner(text, None, |scanner| {
        let mut template_braces: Vec<bool> = Vec::new();
        let mut openings: Vec<usize> = Vec::new();
        let mut gaps: Vec<(usize, usize)> = Vec::new();
        let mut inner: Option<(usize, usize)> = None;
        loop {
            let mut token = scanner.scan();
            if token == Kind::EndOfFile {
                break;
            }
            let start = scanner.token_start() as usize;
            if token == Kind::PrivateIdentifier && scanner.token_end() as usize == start {
                token = scanner.re_scan_hash_token();
            }
            if token == Kind::CloseBraceToken && template_braces.pop() == Some(true) {
                token = scanner.re_scan_template_token(false);
            }
            if token == Kind::OpenBraceToken {
                template_braces.push(false);
            }
            if matches!(token, Kind::TemplateHead | Kind::TemplateMiddle) {
                template_braces.push(true);
            }
            if token == Kind::OpenBracketToken {
                openings.push(start);
            }
            if token != Kind::CloseBracketToken {
                continue;
            }
            let Some(open) = openings.pop() else {
                continue;
            };
            if let Some((in_start, in_end)) = inner
                && in_start > open
            {
                let prefix = &text[open + 1..in_start];
                let suffix = &text[in_end..start];
                let p_trim = prefix.trim_matches(is_js_space);
                let after_readonly = prefix
                    .trim_start_matches(is_js_space)
                    .strip_prefix("readonly");
                let ok_prefix = p_trim.is_empty()
                    || after_readonly
                        .is_some_and(|r| !r.is_empty() && r.trim_matches(is_js_space).is_empty());
                if !ok_prefix || !suffix.trim_matches(is_js_space).is_empty() {
                    continue;
                }
                let leading = prefix.len() - prefix.trim_start_matches(is_js_space).len();
                if prefix[..leading].contains(['\r', '\n']) {
                    gaps.push((open + 1, open + 1 + leading));
                }
                if suffix.contains(['\r', '\n']) {
                    gaps.push((in_end, start));
                }
            } else {
                if !text[open + 1..start].trim_matches(is_js_space).is_empty() {
                    continue;
                }
                if scanner.has_preceding_line_break() {
                    gaps.push((open + 1, start));
                }
            }
            inner = Some((open, scanner.token_end() as usize));
        }
        gaps
    });

    if gaps.is_empty() {
        return text.to_string();
    }
    gaps.sort_by_key(|&(s, _)| s);
    let mut from = 0usize;
    let mut result = String::with_capacity(text.len());
    for (s, e) in gaps {
        if s >= from {
            result.push_str(&text[from..s]);
            from = e;
        }
    }
    result.push_str(&text[from..]);
    result
}
