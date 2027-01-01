//! Text emission and verification shared by reports and their sections.

use archlens_core::js::json_stringify;
use archlens_report_model::doc::Raw;
use archlens_report_model::js_raw::{inline, js_string, raw_truthy, truthy};
use archlens_report_model::records::{
    CodeSnippet, InputRevisionStatus, ProofLevel, ReportPanel, RowKind, proof_display,
};
use indexmap::{IndexMap, IndexSet};
use serde_json::Value;

pub(crate) type Panels<'a> = IndexMap<&'a str, &'a ReportPanel>;

fn lines(numbers: &[u32]) -> String {
    if numbers.is_empty() {
        return "-".to_string();
    }
    let numbers: Vec<String> = numbers.iter().map(u32::to_string).collect();
    numbers.join(",")
}

/// An authored value inside a template literal.
pub(crate) fn printed_value(value: &Raw) -> String {
    js_string(Some(value))
}

/// The needle or line `prefix + value` of a truthy authored value, else nothing.
pub(crate) fn prefixed_raw(prefix: &str, value: &Option<Raw>) -> String {
    raw_truthy(value).map_or_else(String::new, |v| format!("{prefix}{}", printed_value(v)))
}

pub(crate) fn tag(level: ProofLevel) -> String {
    format!("[{}]", proof_display(level).short_tag)
}

fn quote_key(snippet: &CodeSnippet) -> String {
    format!(
        "{}\0{}\0{}\0{}\0{}",
        snippet.side.as_str(),
        snippet.file,
        snippet.line,
        snippet.end_line,
        snippet.quote.as_deref().unwrap_or("")
    )
}

pub(crate) fn not_matched(status: InputRevisionStatus) -> &'static str {
    if status == InputRevisionStatus::Matched {
        ""
    } else {
        " !"
    }
}

fn format_snippet_base(snippet: &CodeSnippet, single: bool) -> String {
    let rows = |kind: RowKind| -> Vec<u32> {
        let rows = snippet.rows.iter().filter(|r| r.kind == kind);
        rows.map(|r| r.line).collect()
    };
    let detail = match truthy(&snippet.limit) {
        Some(limit) => format!(" ({limit})"),
        None if single => String::new(),
        None => format!(
            " +[{}] -[{}]",
            lines(&rows(RowKind::Add)),
            lines(&rows(RowKind::Del))
        ),
    };
    format!(
        "{}:{}-{}@{}{detail}",
        snippet.file,
        snippet.line,
        snippet.end_line,
        snippet.side.as_str()
    )
}

pub(crate) fn at_code(code: &[String]) -> String {
    if code.is_empty() {
        String::new()
    } else {
        format!(" at {}", code.join("; "))
    }
}

// @topic report-claim-checking
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LedgerQuote {
    pub id: String,
    pub rendered: String,
}

// @topic report-claim-checking
#[derive(Clone, Debug, Default)]
pub struct ReportTextLedger {
    pub entries: IndexMap<String, Vec<String>>,
    pub snippets: IndexMap<String, Vec<String>>,
    pub quotes: IndexMap<String, LedgerQuote>,
    pub emitted_quote_ids: IndexSet<String>,
}

/// What the ledger is missing, collected across the checks of one report.
pub(crate) struct Verifier<'a> {
    pub(crate) ledger: &'a ReportTextLedger,
    pub(crate) single: bool,
    pub(crate) drops: Vec<String>,
}

impl Verifier<'_> {
    /// Each non-empty needle must occur in some line emitted under `key`.
    pub(crate) fn lines(&mut self, key: &str, label: &str, needles: &[String]) {
        self.match_lines(key, label, needles, false);
    }

    /// As [`Self::lines`], with runs of whitespace equal to one space.
    pub(crate) fn prose(&mut self, key: &str, label: &str, needles: &[String]) {
        self.match_lines(key, label, needles, true);
    }

    fn match_lines(&mut self, key: &str, label: &str, needles: &[String], normalize: bool) {
        let Some(emitted) = self.ledger.entries.get(key).filter(|l| !l.is_empty()) else {
            self.drops.push(format!("missing {label}"));
            return;
        };
        let normal = |line: &String| {
            if normalize {
                inline(line)
            } else {
                line.clone()
            }
        };
        let emitted: Vec<String> = emitted.iter().map(normal).collect();
        for needle in needles.iter().filter(|n| !n.is_empty()) {
            let needle = normal(needle);
            if !emitted.iter().any(|line| line.contains(&needle)) {
                self.drops.push(format!("missing {label}: {needle}"));
            }
        }
    }

    pub(crate) fn snippets(&mut self, owner: &str, label: &str, panel: Option<&ReportPanel>) {
        let expected: &[CodeSnippet] = panel.map_or(&[], |p| &p.code);
        if expected.is_empty() {
            return;
        }
        let rendered = self.ledger.snippets.get(owner);
        let got = rendered.map_or(0, Vec::len);
        let Some(rendered) = rendered.filter(|_| got == expected.len()) else {
            self.drops.push(format!(
                "missing {label} anchor snippets (expected {}, got {got})",
                expected.len()
            ));
            return;
        };
        for (snippet, actual) in expected.iter().zip(rendered) {
            let base = format_snippet_base(snippet, self.single);
            if !actual.contains(&base) {
                self.drops
                    .push(format!("missing {label} anchor location: {base}"));
            }
            let Some(quote) = &snippet.quote else {
                continue;
            };
            let quoted = json_stringify(&Value::from(quote.as_str()));
            let full = format!("[checked quote={quoted}]");
            let Some(registered) = self.ledger.quotes.get(&quote_key(snippet)) else {
                self.drops
                    .push(format!("missing {label} quote registration: {quoted}"));
                continue;
            };
            let emitted = self.ledger.emitted_quote_ids.contains(&registered.id);
            if actual.contains(&full) {
                if !emitted {
                    self.drops.push(format!(
                        "quote {} full occurrence not recorded as emitted for {label}",
                        registered.id
                    ));
                }
            } else if !actual.contains(&format!("[checked quote ref={}]", registered.id))
                || !emitted
            {
                self.drops
                    .push(format!("missing {label} quote or ref: {full}"));
            }
        }
    }
}

/// The needle `prefix + value`, or nothing when the model has no such value.
pub(crate) fn prefixed(prefix: &str, value: &Option<String>) -> String {
    truthy(value).map_or_else(String::new, |v| format!("{prefix}{v}"))
}

/// The text so far and the record of what it says.
#[derive(Default)]
pub(crate) struct Writer {
    pub(crate) out: Vec<String>,
    pub(crate) ledger: ReportTextLedger,
    pub(crate) single: bool,
}

impl Writer {
    pub(crate) fn emit(&mut self, key: &str, line: String) {
        self.out.push(line.clone());
        self.ledger
            .entries
            .entry(key.to_string())
            .or_default()
            .push(line);
    }

    /// A line that carries no checked fact.
    pub(crate) fn raw(&mut self, line: &str) {
        self.out.push(line.to_string());
    }

    /// One snippet; a repeated quote refers to its first occurrence.
    fn code_snippet(&mut self, snippet: &CodeSnippet) -> String {
        let base = format_snippet_base(snippet, self.single);
        let Some(quote) = &snippet.quote else {
            return base;
        };
        let key = quote_key(snippet);
        if let Some(existing) = self.ledger.quotes.get(&key) {
            return format!("{base} [checked quote ref={}]", existing.id);
        }
        let id = format!("q{}", self.ledger.quotes.len() + 1);
        let rendered = format!(
            "[checked quote={}] ({id})",
            json_stringify(&Value::from(quote.as_str()))
        );
        let line = format!("{base} {rendered}");
        self.ledger.emitted_quote_ids.insert(id.clone());
        self.ledger.quotes.insert(key, LedgerQuote { id, rendered });
        line
    }

    pub(crate) fn snippets(&mut self, owner: &str, panel: Option<&ReportPanel>) -> Vec<String> {
        let Some(panel) = panel.filter(|p| !p.code.is_empty()) else {
            return Vec::new();
        };
        let rendered: Vec<String> = panel.code.iter().map(|s| self.code_snippet(s)).collect();
        self.ledger
            .snippets
            .insert(owner.to_string(), rendered.clone());
        rendered
    }

    pub(crate) fn indented_snippets(
        &mut self,
        key: &str,
        panel: Option<&ReportPanel>,
        indent: &str,
    ) {
        for snippet in self.snippets(key, panel) {
            self.emit(key, format!("{indent}{snippet}"));
        }
    }
}
