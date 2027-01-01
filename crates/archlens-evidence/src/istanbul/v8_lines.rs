//! Per-line coverage attribution from V8 block ranges and source-map segments.

use std::collections::BTreeMap;

use archlens_types::EngineEntity;
use archlens_types::graph::ProviderOutput;

use super::v8_map::{ScriptSource, V8Context, resolve_segment_position};

pub(super) type NestedSpan = ((u32, u32), (u32, u32));

pub(super) struct LineCoverageArgs<'a> {
    pub(super) source: &'a ScriptSource<'a>,
    pub(super) key: &'a str,
    pub(super) file: &'a str,
    pub(super) fn_span: (usize, usize),
    pub(super) owner_span: ((u32, u32), (u32, u32)),
    pub(super) count: u64,
    pub(super) own_ranges: &'a [(usize, usize, u64)],
    pub(super) all_ranges: &'a [(usize, usize, u64)],
    pub(super) nested_spans: &'a [NestedSpan],
}

/// Innermost V8 range containing `offset` (smallest span; later entry breaks ties).
fn innermost_count(ranges: &[(usize, usize, u64)], offset: usize) -> Option<u64> {
    let mut best: Option<(usize, u64)> = None;
    for &(start, end, count) in ranges {
        if start <= offset && offset < end {
            let len = end - start;
            if best.is_none_or(|(best_len, _)| len <= best_len) {
                best = Some((len, count));
            }
        }
    }
    best.map(|(_, count)| count)
}

fn span_max_count(ranges: &[(usize, usize, u64)], start: usize, end: usize) -> Option<u64> {
    let mut best = innermost_count(ranges, start);
    for &(rs, re, _) in ranges {
        for boundary in [rs, re] {
            if boundary > start
                && boundary < end
                && let Some(count) = innermost_count(ranges, boundary)
            {
                best = Some(best.map_or(count, |prev| prev.max(count)));
            }
        }
    }
    best
}

fn position_in_span(position: (u32, u32), span: ((u32, u32), (u32, u32))) -> bool {
    span.0 <= position && position < span.1
}

fn nested_covers_line(
    line: u32,
    start: (u32, u32),
    end: (u32, u32),
    nested_spans: &[NestedSpan],
) -> bool {
    nested_spans
        .iter()
        .any(|&span| span.0 <= start && end < span.1 && span.0.0 <= line && line <= span.1.0)
}

pub(super) fn nested_entity_spans(
    candidates: &[&EngineEntity],
    owner: &EngineEntity,
) -> Vec<NestedSpan> {
    let owner_start = (owner.location.line, owner.location.column);
    let Some(owner_end) = owner.location.end_line.zip(owner.location.end_column) else {
        return Vec::new();
    };
    candidates
        .iter()
        .filter_map(|other| {
            let start = (other.location.line, other.location.column);
            let end = other.location.end_line.zip(other.location.end_column)?;
            (other.id != owner.id
                && owner_start <= start
                && end <= owner_end
                && (start, end) != (owner_start, owner_end))
                .then_some((start, end))
        })
        .collect()
}

pub(super) fn collect_function_lines(
    ctx: &mut V8Context<'_>,
    args: &LineCoverageArgs<'_>,
    output: &mut ProviderOutput,
) -> Option<BTreeMap<u32, u64>> {
    let (fn_start, fn_end) = args.fn_span;
    if fn_start >= fn_end {
        return None;
    }
    let table = &ctx.line_tables[args.key];
    let (s_line, _) = table.line_col(fn_start)?;
    let (e_line, _) = table.line_col(fn_end.saturating_sub(1))?;
    let mut fn_ranges = args.own_ranges.to_vec();
    for &(rs, re, c) in args.all_ranges {
        if rs >= fn_start && re <= fn_end && (rs, re) != (fn_start, fn_end) {
            fn_ranges.push((rs, re, c));
        }
    }
    let mut code_lines = Vec::new();
    for l0 in s_line..=e_line {
        let Some(base) = table.line_start(l0 as usize) else {
            continue;
        };
        let Some((start, end)) = table.code_span(l0 as usize) else {
            continue;
        };
        let start = start.max(fn_start);
        let end = end.min(fn_end);
        if start < end {
            let position = |offset| {
                table
                    .line_col(offset)
                    .map(|(line, col)| (line + 1, col + 1))
            };
            let nested = position(start)
                .zip(position(end - 1))
                .is_some_and(|(s, e)| nested_covers_line(l0 + 1, s, e, args.nested_spans));
            code_lines.push((l0, base, start, end, nested));
        }
    }
    let mut lines = BTreeMap::new();
    let mut record = |orig_line: u32, seg_start: usize, seg_end: usize| {
        let count = if args.count == 0 {
            Some(0)
        } else {
            span_max_count(&fn_ranges, seg_start, seg_end)
        };
        if let Some(count) = count {
            lines
                .entry(orig_line)
                .and_modify(|prev: &mut u64| *prev = (*prev).max(count))
                .or_insert(count);
        }
    };
    match args.source {
        ScriptSource::Direct { .. } => {
            for (l0, _, start, end, nested) in code_lines {
                if !nested {
                    record(l0 + 1, start, end);
                }
            }
        }
        ScriptSource::Mapped { map, .. } => {
            for (l0, base, code_start, code_end, _) in code_lines {
                let Some(segments) = map.lines.get(l0 as usize) else {
                    continue;
                };
                for (i, seg) in segments.iter().enumerate() {
                    let Ok(seg_col) = usize::try_from(seg.generated_column) else {
                        continue;
                    };
                    let seg_start = base.saturating_add(seg_col).max(code_start);
                    let next_off = segments
                        .get(i + 1)
                        .and_then(|n| usize::try_from(n.generated_column).ok())
                        .map_or(code_end, |c| base.saturating_add(c));
                    let seg_end = next_off.min(code_end);
                    if seg_start >= seg_end || seg.source_index < 0 {
                        continue;
                    }
                    let Some((mapped_file, position)) =
                        resolve_segment_position(ctx, map, seg, output)
                    else {
                        continue;
                    };
                    if mapped_file == args.file
                        && position_in_span(position, args.owner_span)
                        && !args
                            .nested_spans
                            .iter()
                            .any(|&span| position_in_span(position, span))
                    {
                        record(position.0, seg_start, seg_end);
                    }
                }
            }
        }
    }
    (!lines.is_empty()).then_some(lines)
}
