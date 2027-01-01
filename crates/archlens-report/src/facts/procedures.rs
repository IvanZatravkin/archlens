use super::ReportFacts;
use archlens_core::ExecutionProcedure;
use archlens_core::js::utf16_len;
use archlens_report_model::records::FlowSide;

/// The one item with the smallest span, or none when several share it.
fn only_smallest<'p, K: Ord>(
    items: &[&'p ExecutionProcedure],
    span: impl Fn(&ExecutionProcedure) -> K,
) -> Option<&'p ExecutionProcedure> {
    let smallest = items.iter().map(|p| span(p)).min()?;
    let mut specific = items.iter().filter(|p| span(p) == smallest);
    match (specific.next(), specific.next()) {
        (Some(only), None) => Some(only),
        _ => None,
    }
}

/// A module body or initializer is not a procedure an anchor can select.
fn entered(p: &ExecutionProcedure) -> Option<String> {
    (!matches!(p.kind.as_str(), "module" | "initializer")).then(|| p.id.clone())
}

// @topic points-to-execution
pub fn callable_at<'f>(
    facts: &'f ReportFacts<'_>,
    side: FlowSide,
    file: &str,
    line: u32,
    end_line: u32,
) -> Option<&'f ExecutionProcedure> {
    let matches: Vec<_> = facts
        .side(side)
        .procedures
        .iter()
        .filter(|p| {
            p.kind == "callable"
                && p.file == file
                && p.location.line <= line
                && p.location.end_line >= end_line
        })
        .collect();
    only_smallest(&matches, |p| {
        i64::from(p.location.end_line) - i64::from(p.location.line)
    })
}

// @topic anchor-resolution
/// The part of a resolved anchor that selects a procedure.
#[derive(Clone, Copy, Debug)]
pub struct ProcedureAnchor<'a> {
    pub file: &'a str,
    pub line: u32,
    pub end_line: u32,
    pub symbol: Option<&'a str>,
    pub quote: Option<&'a str>,
}

// @topic anchor-resolution
pub fn anchored_procedure(
    facts: &ReportFacts<'_>,
    side: FlowSide,
    anchor: ProcedureAnchor<'_>,
) -> Option<String> {
    let procedures = facts
        .side(side)
        .procedures
        .iter()
        .filter(|p| p.file == anchor.file);
    if let Some(symbol) = anchor.symbol.filter(|s| !s.is_empty()) {
        let matches: Vec<_> = procedures
            .filter(|p| p.symbol_id.as_deref() == Some(symbol) || p.id == symbol)
            .collect();
        return match matches[..] {
            [only] => entered(only),
            _ => None,
        };
    }
    let Some(quote) = anchor.quote.filter(|q| !q.is_empty()) else {
        return callable_at(facts, side, anchor.file, anchor.line, anchor.end_line)
            .map(|p| p.id.clone());
    };
    let lines = facts.lines(side, anchor.file)?;
    let end = (anchor.end_line as usize).min(lines.len());
    let start = (anchor.line.saturating_sub(1) as usize).min(end);
    let source = lines[start..end].join("\n");
    let offset = source.find(quote)?;
    let second = offset + source[offset..].chars().next().map_or(1, char::len_utf8);
    if source
        .get(second..)
        .is_some_and(|rest| rest.contains(quote))
    {
        return None;
    }
    // 1-based line and UTF-16 column, as the compiler's locations count them.
    let location_at = |position: usize| {
        let before = &source[..position];
        let line = anchor.line + before.matches('\n').count() as u32;
        let last_line = before.rsplit('\n').next().unwrap_or_default();
        (line, utf16_len(last_line) as u32 + 1)
    };
    let (start_line, start_column) = location_at(offset);
    let (end_line, end_column) = location_at(offset + quote.len());
    let matches: Vec<_> = procedures
        .filter(|p| {
            let loc = &p.location;
            (loc.line < start_line || (loc.line == start_line && loc.column <= start_column))
                && (loc.end_line > end_line
                    || (loc.end_line == end_line && loc.end_column.unwrap_or(0) >= end_column))
        })
        .collect();
    let specific = only_smallest(&matches, |p| {
        let loc = &p.location;
        let columns = loc.end_column.map_or((1_i64 << 53) - 1, i64::from) - i64::from(loc.column);
        (i64::from(loc.end_line) - i64::from(loc.line), columns)
    })?;
    entered(specific)
}

// @topic points-to-execution
pub fn in_context(
    facts: &ReportFacts<'_>,
    side: FlowSide,
    alias: &str,
    file: &str,
    procedure_id: Option<&str>,
) -> bool {
    let facts = facts.side(side);
    match procedure_id.filter(|id| !id.is_empty()) {
        Some(id) => facts
            .reachable_procedures
            .get(alias)
            .is_some_and(|set| set.contains(id)),
        None => facts.reach.get(alias).is_some_and(|set| set.contains(file)),
    }
}
