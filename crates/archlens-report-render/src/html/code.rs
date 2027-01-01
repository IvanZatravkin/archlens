use std::collections::{HashMap, hash_map::Entry};

use archlens_core::js::{encode_uri_component, utf16_slice};
use archlens_drawing::escape_xml as esc;

use crate::highlight::{HighlightError, Highlighter};
use crate::html_values::or_empty;
use archlens_report_model::changes::line_limit;
use archlens_report_model::js_raw::truthy;
use archlens_report_model::model::{
    ChangedFile, CodeRow, CodeSnippet, ExploreItem, FlowSide, ReportSources, RowKind,
};

fn highlight_with_plain_fallback(
    result: Result<Vec<String>, HighlightError>,
    text: &str,
) -> Result<(Vec<String>, bool), HighlightError> {
    match result {
        Ok(lines) => Ok((lines, false)),
        Err(err) if err.backtrack_limit => Ok((crate::highlight::plain_lines(text), true)),
        Err(err) => Err(err),
    }
}

#[cfg(test)]
pub(super) fn highlight_or_plain(
    result: Result<Vec<String>, HighlightError>,
    text: &str,
) -> Result<(Vec<String>, bool), HighlightError> {
    highlight_with_plain_fallback(result, text)
}

fn range(snippet: &CodeSnippet) -> String {
    if snippet.line == snippet.end_line {
        format!("{}:{}", snippet.file, snippet.line)
    } else {
        format!("{}:{}-{}", snippet.file, snippet.line, snippet.end_line)
    }
}

/// Rendering state shared by report panels and the diff page.
pub(super) struct CodeCache<'a> {
    sources: &'a ReportSources,
    base_revision: &'a str,
    head_revision: &'a str,
    highlighter: Highlighter,
    lines: HashMap<(FlowSide, &'a str), (Vec<String>, bool)>,
    base_of: HashMap<&'a str, &'a str>,
}

impl<'a> CodeCache<'a> {
    pub(super) fn new(
        sources: &'a ReportSources,
        changed_files: &'a [ChangedFile],
        base_revision: &'a str,
        head_revision: &'a str,
    ) -> Self {
        let base_of = changed_files
            .iter()
            .map(|c| {
                let before = c.previous_path.as_deref().unwrap_or(&c.file);
                (c.file.as_str(), before)
            })
            .collect();
        Self {
            sources,
            base_revision,
            head_revision,
            highlighter: Highlighter::default(),
            lines: HashMap::new(),
            base_of,
        }
    }

    pub(super) fn short_revision(&self, side: FlowSide) -> String {
        let revision = match side {
            FlowSide::Base => self.base_revision,
            FlowSide::Head => self.head_revision,
        };
        utf16_slice(revision, 0, Some(9))
    }

    fn rows_html(
        &mut self,
        rows: &[CodeRow],
        file: &'a str,
    ) -> Result<(String, bool), HighlightError> {
        let sources = self.sources;
        let mut out = String::new();
        let mut uncolored = false;
        for r in rows {
            let path = match r.side {
                FlowSide::Base => self.base_of.get(file).copied().unwrap_or(file),
                FlowSide::Head => file,
            };
            let (lines, fell_back) = match self.lines.entry((r.side, path)) {
                Entry::Occupied(hit) => hit.into_mut(),
                Entry::Vacant(miss) => {
                    let text = sources.side(r.side).get(path);
                    let text = text.map_or("", String::as_str);
                    let entry = highlight_with_plain_fallback(
                        self.highlighter.highlight_lines(path, text),
                        text,
                    )?;
                    miss.insert(entry)
                }
            };
            uncolored |= *fell_back;
            let highlighted = (r.line as usize)
                .checked_sub(1)
                .and_then(|index| lines.get(index));
            let sign = match r.kind {
                RowKind::Add => "+",
                RowKind::Del => "−",
                RowKind::Ctx => "",
            };
            out.push_str(&format!(
                r#"<tr class="{}{}"><td class="ln">{}</td><td class="sg">{sign}</td><td>{}</td></tr>"#,
                r.kind.as_str(),
                if r.focus == Some(true) { " focus" } else { "" },
                r.line,
                highlighted.map_or("", String::as_str)
            ));
        }
        Ok((out, uncolored))
    }

    pub(super) fn snippet(&mut self, s: &'a CodeSnippet) -> Result<String, HighlightError> {
        let link = or_empty(truthy(&s.diff_file).map(|file| {
            format!(
                r#"<a href="diffs.html#{}" target="_blank">full file diff ↗</a>"#,
                encode_uri_component(file)
            )
        }));
        let limit = or_empty(truthy(&s.limit).map(|limit| {
            format!(
                r#"<p class="hint">{}; see the full file diff.</p>"#,
                esc(limit)
            )
        }));
        let (rows, uncolored) =
            self.rows_html(&s.rows, s.diff_file.as_deref().unwrap_or(&s.file))?;
        let note = if uncolored {
            r#"<p class="hint">Syntax highlighting skipped: backtracking limit reached.</p>"#
        } else {
            ""
        };
        Ok(format!(
            r#"<div class="sn"><div class="sh"><span class="mono">{} <span class="hint">@{} {}</span></span>{link}</div>{limit}{note}<table class="diff">{rows}</table></div>"#,
            esc(&range(s)),
            s.side.as_str(),
            self.short_revision(s.side)
        ))
    }

    pub(super) fn snippets(
        &mut self,
        snippets: &'a [CodeSnippet],
    ) -> Result<String, HighlightError> {
        snippets.iter().map(|s| self.snippet(s)).collect()
    }

    /// The heading and code of one explore item.
    pub(super) fn explore_head(&mut self, x: &'a ExploreItem) -> Result<String, HighlightError> {
        Ok(format!(
            r#"<h4>{} <code>{}</code> <span class="hint">@{}</span></h4>{}"#,
            if truthy(&x.procedure_id).is_some() {
                "In"
            } else {
                "Around"
            },
            esc(x.procedure_id.as_deref().unwrap_or(&x.snippet.file)),
            x.side.as_str(),
            self.snippet(&x.snippet)?
        ))
    }

    /// Every explore item with its callers.
    pub(super) fn explore_items(
        &mut self,
        items: &'a [ExploreItem],
    ) -> Result<String, HighlightError> {
        let mut out = String::new();
        for x in items {
            out.push_str(&self.explore_head(x)?);
            if x.callers.is_empty() {
                out.push_str(&format!(
                    r#"<p class="hint">The review records no caller for this code at {}{}.</p>"#,
                    x.side.as_str(),
                    if truthy(&x.procedure_id).is_some() {
                        ""
                    } else {
                        " (no enclosing procedure)"
                    }
                ));
                continue;
            }
            let shown = if x.callers_total > x.callers.len() {
                format!(", first {} shown", x.callers.len())
            } else {
                String::new()
            };
            out.push_str(&format!(
                r#"<p class="hint">Called from ({}{shown}), per execution reachability:</p><ul>"#,
                x.callers_total
            ));
            for c in &x.callers {
                out.push_str(&format!(
                    r#"<li><details><summary><code>{}</code> · <span class="mono">{}</span> <span class="hint">({}; {})</span></summary>{}</details></li>"#,
                    esc(&c.from),
                    esc(&range(&c.snippet)),
                    esc(&c.via),
                    esc(&c.contexts.join(", ")),
                    self.snippet(&c.snippet)?
                ));
            }
            out.push_str("</ul>");
        }
        Ok(out)
    }

    pub(super) fn explore_block(
        &mut self,
        items: &'a [ExploreItem],
    ) -> Result<String, HighlightError> {
        if items.is_empty() {
            return Ok(String::new());
        }
        Ok(explore_details(&self.explore_items(items)?))
    }

    pub(super) fn file_diff(&mut self, c: &'a ChangedFile) -> Result<String, HighlightError> {
        let name = match truthy(&c.previous_path) {
            Some(before) => format!("{before} → {}", c.file),
            None => c.file.clone(),
        };
        let body = match line_limit(Some(c)) {
            Some(limit) => format!(r#"<p class="hint">{}.</p>"#, esc(&limit)),
            None => {
                let mut sections = Vec::with_capacity(c.sections.len());
                let mut uncolored = false;
                for section in &c.sections {
                    let (html, fell_back) = self.rows_html(section, &c.file)?;
                    sections.push(html);
                    uncolored |= fell_back;
                }
                let note = if uncolored {
                    r#"<p class="hint">Syntax highlighting skipped: backtracking limit reached.</p>"#
                } else {
                    ""
                };
                format!(
                    r#"{note}<table class="diff">{}</table>"#,
                    sections.join(r#"<tr class="gap"><td colspan="3">…</td></tr>"#)
                )
            }
        };
        Ok(format!(
            r#"<h2 id="{}" class="mono">{} {}</h2>{body}"#,
            esc(&c.file),
            esc(&name),
            esc(&c.stat)
        ))
    }
}

pub(super) fn explore_details(body: &str) -> String {
    format!(
        r#"<details class="ex"><summary>explore: enclosing code and callers</summary>{body}</details>"#
    )
}
