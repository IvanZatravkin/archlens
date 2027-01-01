//! Port of highlight.js 11.10.0 (BSD-3-Clause, see THIRD_PARTY_NOTICES.md) with the 12 grammars
//! `src/report/html.ts` registers, and of that file's split of highlighted source into lines.
//!
//! The grammars are data generated from the package: `highlight/generate.cjs`.

mod engine;
mod grammar;
mod pattern;

use archlens_drawing::escape_xml;
use pattern::Pattern;
use std::collections::HashMap;
use std::rc::Rc;

/// A grammar pattern that could not run, for example one that reached the backtracking limit.
#[derive(Debug, thiserror::Error)]
#[error("highlighting failed in /{pattern}/: {message}")]
pub struct HighlightError {
    pub pattern: String,
    pub message: String,
    pub backtrack_limit: bool,
}

/// Keeps what highlight.js keeps between calls, so use one for all files of a report.
pub struct Highlighter {
    /// Compiled on first use; the second slot is the variant that sees U+2028 as a line end.
    patterns: Vec<[Option<Rc<Pattern>>; 2]>,
    /// Per mode: which resume matchers exist and how they numbered the rules.
    matchers: HashMap<usize, (Vec<bool>, Vec<usize>)>,
    /// Per mode: what `END_SAME_AS_BEGIN` remembered.
    kept: HashMap<usize, Option<String>>,
}

impl Default for Highlighter {
    fn default() -> Self {
        Self {
            patterns: vec![[None, None]; grammar::GRAMMARS.patterns.len()],
            matchers: HashMap::new(),
            kept: HashMap::new(),
        }
    }
}

// @topic source-classification
/// `html.ts`'s `LANG`: by the text after the last dot, or the whole path without one.
pub fn language_for_path(path: &str) -> Option<&'static str> {
    Some(match path.rsplit('.').next()? {
        "ts" | "tsx" | "mts" | "cts" => "typescript",
        "js" | "jsx" | "mjs" | "cjs" => "javascript",
        "json" => "json",
        "md" => "markdown",
        "rs" => "rust",
        "py" => "python",
        "rb" => "ruby",
        "go" => "go",
        "java" => "java",
        "css" => "css",
        "html" | "svg" => "xml",
        "yaml" | "yml" => "yaml",
        _ => return None,
    })
}

impl Highlighter {
    /// `hljs.highlight(code, { language, ignoreIllegals: true }).value`.
    pub fn highlight(&mut self, language: &str, code: &str) -> Result<String, HighlightError> {
        Ok(self.run(language, code, true, None)?.value)
    }

    /// A whole file as one HTML string per line, each with its spans closed and reopened.
    pub fn highlight_lines(
        &mut self,
        path: &str,
        text: &str,
    ) -> Result<Vec<String>, HighlightError> {
        let html = match language_for_path(path) {
            Some(language) => self.highlight(language, text)?,
            None => escape_xml(text),
        };
        Ok(split_lines(&html))
    }
}

/// Escaped plain-text lines with no syntax colours (used for unknown languages or highlight fallback).
pub(crate) fn plain_lines(text: &str) -> Vec<String> {
    split_lines(&escape_xml(text))
}

fn split_lines(html: &str) -> Vec<String> {
    let mut lines = Vec::new();
    let mut open: Vec<&str> = Vec::new();
    let mut rest = html.split('\n').peekable();
    while let Some(mut line) = rest.next() {
        if rest.peek().is_some() {
            line = line.strip_suffix('\r').unwrap_or(line);
        }
        let mut out = open.concat();
        out.push_str(line);
        // Text is escaped, so every `<` starts one of the highlighter's tags.
        for (at, _) in line.match_indices('<') {
            let tag = &line[at..];
            if tag.starts_with("</span>") {
                open.pop();
            } else if let Some(end) = tag.find('>').filter(|_| tag.starts_with("<span")) {
                open.push(&tag[..=end]);
            }
        }
        out.push_str(&"</span>".repeat(open.len()));
        lines.push(out);
    }
    lines
}

#[cfg(test)]
mod tests;
