use std::collections::HashSet;
use std::sync::LazyLock;

use indexmap::IndexSet;
use regex::Regex;

use crate::facts::{ChangedLines, ReportFacts, changed_lines};
use crate::resolution::SnippetSource;
use archlens_report_model::changes::line_limit;
use archlens_report_model::model::{
    CodeRow, CodeSnippet, ExploreCaller, ExploreItem, FlowSide, NOT_ANALYSED, ResolvedAnchor,
    RowKind,
};
use archlens_report_model::text_scan::pattern;

const EXPLORE_MAX_PROCEDURE: i64 = 60;
const EXPLORE_AROUND: u32 = 12;
const CALLER_AROUND: u32 = 4;
const MAX_CALLERS: usize = 15;

/// The phrase with its surrounding separators and optional brackets, in any case.
pub(super) static NOT_ANALYSED_TEXT: LazyLock<Regex> = LazyLock::new(|| {
    pattern(&format!(
        r"(?i)(?:{{s}}|[,;·—-])*\(?{NOT_ANALYSED}\)?(?:{{s}}|[,;.·—-])*"
    ))
});

/// Builds snippets and records which files of which side they show.
pub(super) struct Snippets<'f, 'd> {
    facts: &'f ReportFacts<'d>,
    used: [IndexSet<String>; 2],
}

impl<'f, 'd> Snippets<'f, 'd> {
    pub(super) fn new(facts: &'f ReportFacts<'d>) -> Self {
        Self {
            facts,
            used: Default::default(),
        }
    }

    pub(super) fn take_used(self) -> [IndexSet<String>; 2] {
        self.used
    }
}

pub(super) fn index(side: FlowSide) -> usize {
    match side {
        FlowSide::Base => 0,
        FlowSide::Head => 1,
    }
}

impl SnippetSource for Snippets<'_, '_> {
    fn snippet(
        &mut self,
        side: FlowSide,
        file: &str,
        line: u32,
        end_line: u32,
        focus: Option<(u32, u32)>,
        quote: Option<&str>,
    ) -> CodeSnippet {
        self.used[index(side)].insert(file.to_string());
        let snippet = code_snippet(self.facts, side, file, line, end_line, focus, quote);
        for row in snippet.rows.iter().filter(|row| row.side != side) {
            let previous = self
                .facts
                .by_head
                .get(file)
                .and_then(|&i| self.facts.changed[i].previous_path.as_deref());
            self.used[index(row.side)].insert(previous.unwrap_or(file).to_string());
        }
        snippet
    }

    fn explore(&mut self, anchors: &[ResolvedAnchor]) -> Vec<ExploreItem> {
        explore_items(self, anchors)
    }
}

/// The whole-anchor snippet of each anchor.
pub(super) fn anchor_code(
    snippets: &mut Snippets<'_, '_>,
    anchors: &[ResolvedAnchor],
) -> Vec<CodeSnippet> {
    anchors
        .iter()
        .map(|r| {
            snippets.snippet(
                r.side,
                &r.file,
                r.line,
                r.end_line,
                None,
                r.quote.as_deref(),
            )
        })
        .collect()
}

/// Rows for lines `line..endLine` of one side. At head, base lines deleted at a point inside the
/// range are shown where they were removed; at base, deleted lines are marked in place.
fn code_snippet(
    f: &ReportFacts<'_>,
    side: FlowSide,
    file: &str,
    line: u32,
    end_line: u32,
    focus: Option<(u32, u32)>,
    quote: Option<&str>,
) -> CodeSnippet {
    let changed = changed_lines(f, side, file);
    let has = |n: u32| match &changed {
        ChangedLines::All => true,
        ChangedLines::Unknown => false,
        ChangedLines::Lines(lines) => lines.contains(&n),
    };
    let by_side = match side {
        FlowSide::Head => &f.by_head,
        FlowSide::Base => &f.by_base,
    };
    let c = by_side.get(file).map(|&i| &f.changed[i]);
    let mut rows = Vec::new();
    for n in line..=end_line {
        if side == FlowSide::Head {
            for h in c.into_iter().flat_map(|c| &c.hunks) {
                let at = if h.new[1] == 0 {
                    h.new[0] + 1
                } else {
                    h.new[0]
                };
                if at == n {
                    rows.extend(h.deleted.iter().map(|&line| CodeRow {
                        kind: RowKind::Del,
                        side: FlowSide::Base,
                        line,
                        focus: None,
                    }));
                }
            }
        }
        let kind = match side {
            _ if !has(n) => RowKind::Ctx,
            FlowSide::Head => RowKind::Add,
            FlowSide::Base => RowKind::Del,
        };
        rows.push(CodeRow {
            kind,
            side,
            line: n,
            focus: focus.filter(|&(a, b)| n >= a && n <= b).map(|_| true),
        });
    }
    let limit = match changed {
        ChangedLines::Unknown => line_limit(c),
        _ => None,
    };
    CodeSnippet {
        side,
        file: file.to_string(),
        line,
        end_line,
        rows,
        quote: quote.map(str::to_string),
        diff_file: c.map(|c| c.file.clone()),
        limit,
    }
}

/// The enclosing procedure of each anchor and its callers, as recorded by execution reachability.
fn explore_items(snippets: &mut Snippets<'_, '_>, anchors: &[ResolvedAnchor]) -> Vec<ExploreItem> {
    let facts = snippets.facts;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for r in anchors {
        let p = facts
            .side(r.side)
            .procedures
            .iter()
            .filter(|x| {
                x.file == r.file && x.location.line <= r.line && x.location.end_line >= r.end_line
            })
            .min_by_key(|x| {
                let span = i64::from(x.location.end_line) - i64::from(x.location.line);
                (x.kind == "module", span)
            });
        let spot = p.map_or_else(|| format!("{}:{}", r.file, r.line), |p| p.id.clone());
        if !seen.insert((index(r.side), spot)) {
            continue;
        }
        // Every anchor names a captured file.
        let n = facts.lines(r.side, &r.file).map_or(0, |l| l.len()) as u32;
        let procedure = p.filter(|p| p.kind != "module");
        let whole = procedure.filter(|p| {
            i64::from(p.location.end_line) - i64::from(p.location.line) <= EXPLORE_MAX_PROCEDURE
        });
        let (a, b) = match whole {
            Some(p) => (p.location.line, p.location.end_line),
            None => (
                r.line.saturating_sub(EXPLORE_AROUND).max(1),
                n.min(r.end_line + EXPLORE_AROUND),
            ),
        };
        let callers = p
            .and_then(|p| facts.side(r.side).callers.get(&p.id))
            .map_or(&[][..], Vec::as_slice);
        let snippet = snippets.snippet(
            r.side,
            &r.file,
            a,
            b,
            Some((r.line, r.end_line)),
            r.quote.as_deref(),
        );
        let shown = callers
            .iter()
            .take(MAX_CALLERS)
            .map(|c| {
                let m = facts
                    .lines(r.side, &c.file)
                    .map_or(c.line, |l| l.len() as u32);
                ExploreCaller {
                    from: c.from.clone(),
                    via: c.via.clone(),
                    contexts: c.contexts.clone(),
                    snippet: snippets.snippet(
                        r.side,
                        &c.file,
                        c.line.saturating_sub(CALLER_AROUND).max(1),
                        m.min(c.line + CALLER_AROUND),
                        Some((c.line, c.line)),
                        None,
                    ),
                }
            })
            .collect();
        out.push(ExploreItem {
            side: r.side,
            procedure_id: procedure.map(|p| p.id.clone()),
            procedure_name: procedure.map(|p| p.name.clone()),
            snippet,
            callers_total: callers.len(),
            callers: shown,
        });
    }
    out
}
