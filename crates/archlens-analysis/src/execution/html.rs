use std::collections::HashMap;

use regex::Regex;

// ---- Inert HTML module script scanner (mirrors src/execution/html.ts) ----

pub(super) struct HtmlScriptMatch {
    pub(super) src: String,
    pub(super) start: usize,
    pub(super) end: usize,
}

pub(super) fn html_module_scripts(text: &str) -> Vec<HtmlScriptMatch> {
    const JS_SPACE: &str =
        r"\t-\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";
    let tag_re = Regex::new(&format!(
        r"^<[{JS_SPACE}]*(/?)[{JS_SPACE}]*([A-Za-z][A-Za-z0-9_:-]*)(?-u:\b)"
    ))
    .unwrap();
    let attr_re = Regex::new(&format!(
        r#"([^{JS_SPACE}=<>/]+)(?:[{JS_SPACE}]*=[{JS_SPACE}]*(?:"([^"]*)"|'([^']*)'|([^{JS_SPACE}>]+)))?"#
    ))
    .unwrap();
    let script_close_re = Regex::new(&format!(r"</(?i-u:script)[{JS_SPACE}]*>")).unwrap();
    let style_close_re = Regex::new(&format!(r"</(?i-u:style)[{JS_SPACE}]*>")).unwrap();
    let textarea_close_re = Regex::new(&format!(r"</(?i-u:textarea)[{JS_SPACE}]*>")).unwrap();
    let title_close_re = Regex::new(&format!(r"</(?i-u:title)[{JS_SPACE}]*>")).unwrap();

    let mut result = Vec::new();
    let bytes = text.as_bytes();
    let mut i = 0usize;
    let mut inert = 0usize;

    while i < bytes.len() {
        let Some(rel) = text[i..].find('<') else {
            break;
        };
        let start = i + rel;
        if text[start..].starts_with("<!--") {
            match text[start + 4..].find("-->") {
                Some(off) => i = start + 4 + off + 3,
                None => break,
            }
            continue;
        }
        let Some(caps) = tag_re.captures(&text[start..]) else {
            i = start + 1;
            continue;
        };
        let whole_len = caps.get(0).unwrap().end();
        let closing = !caps.get(1).unwrap().as_str().is_empty();
        let name = caps.get(2).unwrap().as_str().to_ascii_lowercase();

        let mut end = start + whole_len;
        let mut quote = 0u8;
        while end < bytes.len() {
            let b = bytes[end];
            if quote != 0 {
                if b == quote {
                    quote = 0;
                }
            } else if b == b'"' || b == b'\'' {
                quote = b;
            } else if b == b'>' {
                break;
            }
            end += 1;
        }
        if end >= bytes.len() {
            break;
        }
        let body = &text[start + whole_len..end];
        i = end + 1;

        if name == "template" || name == "noscript" {
            inert = if closing {
                inert.saturating_sub(1)
            } else {
                inert + 1
            };
            continue;
        }
        if closing {
            continue;
        }
        if name == "script" {
            let mut attrs: HashMap<String, String> = HashMap::new();
            for ac in attr_re.captures_iter(body) {
                let k = ac.get(1).unwrap().as_str().to_ascii_lowercase();
                attrs.entry(k).or_insert_with(|| {
                    ac.get(2)
                        .or_else(|| ac.get(3))
                        .or_else(|| ac.get(4))
                        .map(|m| m.as_str().to_string())
                        .unwrap_or_default()
                });
            }
            if inert == 0
                && attrs
                    .get("type")
                    .is_some_and(|t| t.eq_ignore_ascii_case("module"))
                && let Some(src) = attrs.get("src").filter(|s| !s.is_empty())
            {
                result.push(HtmlScriptMatch {
                    src: src.clone(),
                    start,
                    end: end + 1,
                });
            }
            i = script_close_re
                .find(&text[i..])
                .map(|m| i + m.end())
                .unwrap_or(bytes.len());
        } else if let Some(re) = match name.as_str() {
            "style" => Some(&style_close_re),
            "textarea" => Some(&textarea_close_re),
            "title" => Some(&title_close_re),
            _ => None,
        } {
            i = re
                .find(&text[i..])
                .map(|m| i + m.end())
                .unwrap_or(bytes.len());
        }
    }
    result
}
