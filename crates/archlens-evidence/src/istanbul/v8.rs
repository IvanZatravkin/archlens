//! V8 precise coverage (`NODE_V8_COVERAGE` and capture-kit `coverage.json`) mapped to
//! TypeScript functions through source maps, in the same `istanbul-by-function` family.

use std::collections::BTreeMap;

use archlens_core::connectors::checks::format_revision_status_line;
use archlens_core::connectors::model::ConnectorResult;
use archlens_core::connectors::runtime::RuntimeInputFacts;
use archlens_types::EngineEntity;
use archlens_types::graph::ProviderOutput;
use indexmap::IndexMap;
use serde_json::{Value, json};

use super::super::{Capture, gap, matches_v8_function_name};
use super::v8_line_table::LineTable;
use super::v8_lines::{LineCoverageArgs, collect_function_lines, nested_entity_spans};
use super::v8_map::{ScriptSource, V8Context, map_offset, resolve_script_source};
use super::{COVERAGE, SOURCE};

struct FunctionMeasurement<'a> {
    entity: &'a EngineEntity,
    hits: u64,
    /// `None` when block coverage was unavailable for a called run; otherwise original line -> hits.
    lines: Option<BTreeMap<u32, u64>>,
}

fn is_ignored_url(url: &str) -> bool {
    url.is_empty()
        || url.starts_with("node:")
        || url.starts_with("v8/")
        || url.starts_with("native ")
        || url.contains("/node_modules/")
        || url.starts_with("node_modules/")
}

fn match_v8_entity<'a>(
    candidates: &[&'a EngineEntity],
    point: (u32, u32),
    orig_end: Option<(u32, u32)>,
    fn_name: &str,
) -> Option<(&'a EngineEntity, bool)> {
    let spans = candidates.iter().filter_map(|&entity| {
        let loc = &entity.location;
        let start = (loc.line, loc.column);
        let end = loc.end_line.zip(loc.end_column)?;
        (start <= point && point < end).then_some((start, end, entity))
    });
    let start = spans.clone().map(|s| s.0).max()?;
    let end = spans.clone().map(|s| s.1).min()?;
    let mut best: Option<&'a EngineEntity> = None;
    for (s, e, entity) in spans {
        if (s, e) != (start, end) {
            continue;
        }
        let name_ok = if fn_name.is_empty() {
            entity.name.as_deref() == Some("default") && orig_end == Some(end)
        } else {
            matches_v8_function_name(entity, fn_name)
        };
        if !name_ok {
            continue;
        }
        match best {
            None => best = Some(entity),
            Some(prev) => {
                let prev_fn = prev.subkind.as_deref() == Some("function");
                let cur_fn = entity.subkind.as_deref() == Some("function");
                if cur_fn && !prev_fn {
                    best = Some(entity);
                } else if cur_fn == prev_fn {
                    return None;
                }
            }
        }
    }
    let entity = best?;
    let end_matched = orig_end == entity.location.end_line.zip(entity.location.end_column);
    Some((entity, end_matched))
}

fn parse_func_ranges(func: &Value, text_len: usize) -> Option<Vec<(usize, usize, u64)>> {
    let ranges = func["ranges"].as_array()?;
    let parsed: Option<Vec<_>> = ranges
        .iter()
        .map(|range| {
            let start = usize::try_from(range["startOffset"].as_u64()?).ok()?;
            let end = usize::try_from(range["endOffset"].as_u64()?).ok()?;
            let count = range["count"].as_u64()?;
            (start < end && end <= text_len).then_some((start, end, count))
        })
        .collect();
    let parsed = parsed?;
    let &(parent_start, parent_end, _) = parsed.first()?;
    parsed
        .iter()
        .all(|&(start, end, _)| parent_start <= start && end <= parent_end)
        .then_some(parsed)
}

fn process_script<'a>(
    ctx: &mut V8Context<'a>,
    script: &Value,
    measured: &mut IndexMap<&'a str, Option<FunctionMeasurement<'a>>>,
    output: &mut ProviderOutput,
) {
    let url = script["url"].as_str().unwrap_or("");
    if is_ignored_url(url) {
        return;
    }
    let Some(source) = resolve_script_source(ctx, url, output) else {
        return;
    };
    let (key, text) = match &source {
        ScriptSource::Mapped {
            bundle_path, text, ..
        } => ((*bundle_path).to_string(), *text),
        ScriptSource::Direct { file, text } => (file.clone(), *text),
    };
    ctx.line_tables
        .entry(key.clone())
        .or_insert_with(|| LineTable::build(text));
    let Some(funcs) = script["functions"].as_array() else {
        return;
    };
    let text_len = ctx.line_tables[&key].len();
    let Some(per_func) = funcs
        .iter()
        .map(|func| parse_func_ranges(func, text_len))
        .collect::<Option<Vec<_>>>()
    else {
        ctx.invalidate_source(&source);
        ctx.note_gap(
            output,
            Some(&key),
            format!("V8 coverage offset out of range or malformed range for {key}."),
        );
        return;
    };
    let all_ranges: Vec<(usize, usize, u64)> = per_func.iter().flatten().copied().collect();
    let mut script_hits: IndexMap<&'a str, Option<(FunctionMeasurement<'a>, bool)>> =
        IndexMap::new();
    for (func, own_ranges) in funcs.iter().zip(&per_func) {
        let fn_name = func["functionName"].as_str().unwrap_or("");
        let Some(&(start_off, end_off, count)) = own_ranges.first() else {
            continue;
        };
        if (fn_name.is_empty() && start_off == 0) || fn_name == "<instance_members_initializer>" {
            continue;
        }
        let table = &ctx.line_tables[&key];
        let (fs, fe) = (start_off, end_off);
        let (Some((s_line, s_col)), Some((e_line, e_col))) =
            (table.line_col(fs), table.line_col(fe))
        else {
            ctx.invalidate_source(&source);
            ctx.note_gap(
                output,
                Some(&key),
                format!("V8 coverage offset out of range for {key}."),
            );
            return;
        };
        let Some((file, point)) = map_offset(ctx, &source, s_line, s_col, output) else {
            continue;
        };
        let orig_end = map_offset(ctx, &source, e_line, e_col, output)
            .filter(|(ef, _)| ef == &file)
            .map(|(_, pos)| pos);
        let Some((entity, end_matched, nested_spans)) =
            ctx.functions.get(file.as_str()).and_then(|candidates| {
                let (entity, end_matched) = match_v8_entity(candidates, point, orig_end, fn_name)?;
                Some((entity, end_matched, nested_entity_spans(candidates, entity)))
            })
        else {
            continue;
        };
        let has_blocks = func["isBlockCoverage"].as_bool().unwrap_or(false) || count == 0;
        let lines = if has_blocks {
            let args = LineCoverageArgs {
                source: &source,
                key: &key,
                file: &file,
                fn_span: (fs, fe),
                owner_span: (
                    (entity.location.line, entity.location.column),
                    entity
                        .location
                        .end_line
                        .zip(entity.location.end_column)
                        .unwrap_or((entity.location.line, entity.location.column)),
                ),
                count,
                own_ranges,
                all_ranges: &all_ranges,
                nested_spans: &nested_spans,
            };
            collect_function_lines(ctx, &args, output)
        } else {
            None
        };
        let entry = FunctionMeasurement {
            entity,
            hits: count,
            lines,
        };
        script_hits
            .entry(entity.id.as_str())
            .and_modify(|slot| match slot {
                Some((_, prev_end)) if end_matched && !*prev_end => {
                    *slot = Some((
                        FunctionMeasurement {
                            entity,
                            hits: count,
                            lines: entry.lines.clone(),
                        },
                        true,
                    ));
                }
                Some((_, prev_end)) if !end_matched && *prev_end => {}
                _ => *slot = None,
            })
            .or_insert(Some((entry, end_matched)));
    }
    merge_script_hits(script_hits, measured);
}

fn merge_script_hits<'a>(
    script_hits: IndexMap<&'a str, Option<(FunctionMeasurement<'a>, bool)>>,
    measured: &mut IndexMap<&'a str, Option<FunctionMeasurement<'a>>>,
) {
    for (id, entry) in script_hits {
        let Some((incoming, _)) = entry else {
            measured.insert(id, None);
            continue;
        };
        match measured.get_mut(id) {
            None => {
                measured.insert(id, Some(incoming));
            }
            Some(slot) => {
                let Some(existing) = slot.as_mut() else {
                    continue;
                };
                let Some(sum) = existing.hits.checked_add(incoming.hits) else {
                    *slot = None;
                    continue;
                };
                existing.hits = sum;
                match (&mut existing.lines, incoming.lines) {
                    (Some(dst), Some(src)) => {
                        for (line, count) in src {
                            dst.entry(line)
                                .and_modify(|c| *c = c.saturating_add(count))
                                .or_insert(count);
                        }
                    }
                    _ => existing.lines = None,
                }
            }
        }
    }
}

pub(super) fn collect(
    capture: &Capture<'_>,
    input: &ConnectorResult<RuntimeInputFacts>,
) -> Option<ProviderOutput> {
    let declared_cov = input
        .facts
        .as_ref()
        .is_some_and(|f| f.manifest.coverage_path.is_some() || f.v8_coverage.is_some())
        || input.checks.inputs.iter().any(|e| e.kind == "v8-coverage")
        || input
            .checks
            .missing_inputs
            .iter()
            .any(|m| m.kind == "v8-coverage" && m.path.is_some());
    if !declared_cov {
        return None;
    }
    let mut output = ProviderOutput {
        provider: COVERAGE.provider.into(),
        ..ProviderOutput::default()
    };
    let Some(facts) = input
        .facts
        .as_ref()
        .filter(|_| capture.matches_revision(input))
    else {
        let msg = format!(
            "No V8 coverage verified for this revision. {}",
            input.status_lines.join(" ")
        );
        gap(&mut output, SOURCE.families, None, None, msg);
        return Some(output);
    };
    let Some(revision) = facts.coverage_revision.as_ref() else {
        gap(
            &mut output,
            SOURCE.families,
            None,
            None,
            "No V8 coverage verified for this revision. Coverage revision was not recorded.".into(),
        );
        return Some(output);
    };
    let coverage_matches = revision.status == "matched"
        && capture.head.revision.is_some()
        && revision.expected_revision == capture.head.revision;
    if !coverage_matches {
        let status = if revision.status == "matched" {
            "Coverage revision does not match the captured head.".to_string()
        } else {
            format_revision_status_line(revision)
        };
        gap(
            &mut output,
            SOURCE.families,
            None,
            None,
            format!("No V8 coverage verified for this revision. {status}"),
        );
        return Some(output);
    }
    let Some(scripts) = facts.v8_coverage.as_deref() else {
        let msg = format!(
            "V8 coverage could not be read. {}",
            input.status_lines.join(" ")
        );
        gap(&mut output, SOURCE.families, None, None, msg);
        return Some(output);
    };
    let mut ctx = V8Context::new(capture, input, facts);
    let mut measured = IndexMap::new();
    for script in scripts {
        process_script(&mut ctx, script, &mut measured, &mut output);
    }
    for (id, measurement) in measured {
        let Some(m) = measurement else {
            let msg = format!("Missing or ambiguous V8 coverage count for {id}.");
            gap(&mut output, SOURCE.families, None, Some(id), msg);
            continue;
        };
        if ctx.invalid_files.contains(&m.entity.location.file) {
            continue;
        }
        let mut attrs = json!({"joinKey": m.entity.id, "hits": m.hits});
        if let Some(lines) = m.lines
            && !lines.is_empty()
        {
            let covered = lines.values().filter(|&&c| c > 0).count() as u64;
            attrs["coveredLines"] = json!(covered);
            attrs["executableLines"] = json!(lines.len() as u64);
        }
        output.entities.push(EngineEntity {
            id: format!("{}:{}", COVERAGE.provider, m.entity.id),
            provider: COVERAGE.provider.into(),
            kind: "extension".into(),
            subkind: Some(COVERAGE.kind.into()),
            name: m.entity.name.clone(),
            qualified_name: m.entity.qualified_name.clone(),
            exported: None,
            location: m.entity.location.clone(),
            certainty: "measured".into(),
            text: None,
            attrs: Some(attrs),
        });
    }
    output.collected.insert(COVERAGE.kind.into());
    Some(output)
}
