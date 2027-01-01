use std::sync::LazyLock;

use regex::Regex;

use super::super::class::{escape_into, parse_class};
use super::{NO_DOT, NO_TRAVERSAL, Parsed, Part, STAR, STAR_NO_EMPTY, Tree};
use crate::js::is_js_space;

impl Tree {
    fn is_start(&self, node: usize) -> bool {
        let Some(parent) = self.nodes[node].parent else {
            return true;
        };
        let index = self.nodes[node].parent_index;
        self.is_start(parent)
            && (0..index).all(|i| {
                self.child(parent, i)
                    .is_some_and(|c| self.nodes[c].kind == Some('!'))
            })
    }

    fn is_end(&self, node: usize) -> bool {
        let Some(parent) = self.nodes[node].parent else {
            return true;
        };
        if self.nodes[parent].kind == Some('!') {
            return true;
        }
        self.is_end(parent)
            && (self.nodes[node].kind.is_none()
                || self.nodes[node].parent_index + 1 == self.nodes[parent].parts.len())
    }

    fn text(&self, node: usize) -> String {
        let of = |part: &Part| match part {
            Part::Text(text) => text.clone(),
            Part::Node(id) => self.text(*id),
        };
        let parts: Vec<String> = self.nodes[node].parts.iter().map(of).collect();
        match self.nodes[node].kind {
            None => parts.concat(),
            Some(kind) => format!("{kind}({})", parts.join("|")),
        }
    }

    pub(in crate::glob_set) fn pattern(mut self, copies: &mut usize) -> Result<Parsed, String> {
        self.normalize(copies)?;
        let (source, body) = self.source(0, false);
        if let Some(error) = self.refused {
            return Err(error.to_string());
        }
        if !self.nodes[0].magic {
            return Ok(Parsed::Literal(body));
        }
        if self.unicode && has_identity_escape(&source) {
            // JavaScript refuses these escapes under the `u` flag; `regress` would take them.
            return Err(format!(
                "Invalid regular expression: /^{source}$/u: Invalid escape"
            ));
        }
        Ok(Parsed::Expression {
            source,
            unicode: self.unicode,
        })
    }

    /// The expression for a node, and its text should nothing in it turn out to be a wildcard.
    fn source(&mut self, node: usize, allow_dot: bool) -> (String, String) {
        let Some(kind) = self.nodes[node].kind else {
            return self.sequence_source(node, allow_dot);
        };
        let mut body = self.alternatives(node, allow_dot);
        let at_start = self.is_start(node);
        if at_start && self.is_end(node) && body.is_empty() && kind != '!' {
            // An extglob that is the whole segment and holds nothing is literal.
            let text = self.text(node);
            let node = &mut self.nodes[node];
            node.parts = vec![Part::Text(text.clone())];
            node.kind = None;
            node.magic = false;
            return (text.clone(), unescape(&text));
        }
        let mut dotted = String::new();
        if matches!(kind, '*' | '+') && !allow_dot {
            dotted = self.alternatives(node, true);
            if dotted == body {
                dotted.clear();
            }
        }
        if !dotted.is_empty() {
            body = format!("(?:{body})(?:{dotted})*?");
        }
        let no_dot = if at_start && !allow_dot { NO_DOT } else { "" };
        let source = if kind == '!' && self.nodes[node].empty {
            format!("{no_dot}{STAR_NO_EMPTY}")
        } else {
            let close = match kind {
                '!' => format!(")){no_dot}{STAR})"),
                '@' => ")".to_string(),
                '?' => ")?".to_string(),
                '+' if !dotted.is_empty() => ")".to_string(),
                '*' if !dotted.is_empty() => ")?".to_string(),
                repeat => format!("){repeat}"),
            };
            let open = if kind == '!' { "(?:(?!(?:" } else { "(?:" };
            format!("{open}{body}{close}")
        };
        let literal = unescape(&body);
        (source, literal)
    }

    fn alternatives(&mut self, node: usize, allow_dot: bool) -> String {
        let mut sources = Vec::new();
        for part in self.nodes[node].parts.clone() {
            if let Part::Node(id) = part {
                sources.push(self.source(id, allow_dot).0);
            }
        }
        if self.is_start(node) && self.is_end(node) {
            sources.retain(|s| !s.is_empty());
        }
        sources.join("|")
    }

    fn sequence_source(&mut self, node: usize, allow_dot: bool) -> (String, String) {
        let parts = self.nodes[node].parts.clone();
        let no_empty = self.is_start(node)
            && self.is_end(node)
            && parts.iter().all(|p| matches!(p, Part::Text(_)));
        let mut source = String::new();
        for part in &parts {
            match part {
                Part::Text(text) => source.push_str(&self.glob_source(node, text, no_empty)),
                Part::Node(id) => {
                    source.push_str(&self.source(*id, allow_dot).0);
                    self.nodes[node].magic |= self.nodes[*id].magic;
                }
            }
        }
        let mut start = "";
        if self.is_start(node)
            && let Some(Part::Text(first)) = parts.first()
            && !(parts.len() == 1 && (first == "." || first == ".."))
        {
            let guarded = |rest: &str| rest.starts_with(['[', '.']);
            let after = |prefix: &str| source.strip_prefix(prefix).is_some_and(guarded);
            if (allow_dot && guarded(&source)) || after(r"\.") || after(r"\.\.") {
                start = NO_TRAVERSAL;
            } else if !allow_dot && guarded(&source) {
                start = NO_DOT;
            }
        }
        let in_negation = self.nodes[node]
            .parent
            .is_some_and(|p| self.nodes[p].kind == Some('!'));
        let end = if in_negation && self.filled {
            r"(?:$|\/)"
        } else {
            ""
        };
        let literal = unescape(&source);
        (format!("{start}{source}{end}"), literal)
    }

    fn glob_source(&mut self, node: usize, glob: &str, no_empty: bool) -> String {
        let chars: Vec<char> = glob.chars().collect();
        let only_stars = chars.iter().all(|&c| c == '*');
        let mut source = String::new();
        let (mut i, mut escaping, mut in_star) = (0, false, false);
        while i < chars.len() {
            let c = chars[i];
            i += 1;
            if escaping {
                escaping = false;
                if "().*{}+?[]^$\\!".contains(c) {
                    source.push('\\');
                }
                source.push(c);
                continue;
            }
            if c == '*' {
                if !in_star {
                    in_star = true;
                    source.push_str(if no_empty && only_stars {
                        STAR_NO_EMPTY
                    } else {
                        STAR
                    });
                    self.nodes[node].magic = true;
                }
                continue;
            }
            in_star = false;
            match c {
                '\\' if i == chars.len() => source.push_str("\\\\"),
                '\\' => escaping = true,
                '?' => {
                    source.push_str("[^/]");
                    self.nodes[node].magic = true;
                }
                _ => {
                    if c == '['
                        && let Some(class) = parse_class(&chars, i - 1)
                    {
                        // Of the characters read as the class, not of its translation: a range out of
                        // order is dropped from that.
                        if class.beyond_u_ffff {
                            self.refused =
                                Some("a character beyond U+FFFF inside […] is not supported");
                        }
                        source.push_str(&class.source);
                        self.unicode |= class.unicode;
                        self.nodes[node].magic |= class.magic;
                        i += class.length - 1;
                        continue;
                    }
                    escape_into(c, &mut source);
                }
            }
        }
        source
    }
}

/// Whether `source` escapes, outside a class, a character that the `u` flag does not allow to be
/// escaped there.
fn has_identity_escape(source: &str) -> bool {
    let (mut chars, mut in_class) = (source.chars(), false);
    while let Some(c) = chars.next() {
        match c {
            '\\' => {
                if let Some(next) = chars.next()
                    && !in_class
                    && ("-#,!".contains(next) || is_js_space(next))
                {
                    return true;
                }
            }
            '[' => in_class = true,
            ']' => in_class = false,
            _ => {}
        }
    }
    false
}

/// minimatch's `unescape`: `[x]` becomes `x`, then `\x` becomes `x`.
fn unescape(text: &str) -> String {
    static BRACKETED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"([^\\\n\r\x{2028}\x{2029}]|^)\[([^/\\])\]").expect("static regex")
    });
    static ESCAPED: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\\([^/])").expect("static regex"));
    let text = BRACKETED.replace_all(text, "${1}${2}");
    ESCAPED.replace_all(&text, "${1}").into_owned()
}
