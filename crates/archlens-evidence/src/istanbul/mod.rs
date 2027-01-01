//! Istanbul function counters on the declarations and members of the captured program.

mod v8;
mod v8_line_table;
mod v8_lines;
mod v8_map;

use std::collections::{BTreeMap, HashMap};

use archlens_core::connectors::istanbul_coverage::{coverage_files, function_counts};
use archlens_types::EngineEntity;
use archlens_types::graph::ProviderOutput;
use archlens_types::graph::attach::{Family, JoinKey};
use indexmap::IndexMap;
use serde_json::{Value, json};

use super::{Capture, Source, gap};

const COVERAGE: Family = Family {
    provider: "istanbul-coverage",
    kind: "istanbul-by-function",
    key: JoinKey::EntityId,
    link_roles: &[],
};

pub(super) const NEEDS: super::Needs = super::Needs {
    history: false,
    changes: false,
    measurements: true,
    code: true,
    on_request: false,
};

pub(super) const SOURCE: Source = Source {
    families: &[COVERAGE],
    collect,
};

// Both use UTF-16. Istanbul alone starts columns at zero.
fn position(value: &Value) -> Option<(u32, u32)> {
    let line = u32::try_from(value["line"].as_u64()?).ok()?;
    let column = u32::try_from(value["column"].as_u64()?).ok()?;
    Some((line, column.checked_add(1)?))
}

type FunctionEnd<'a> = (&'a str, (u32, u32));
type FunctionAtEnd<'a> = (bool, Option<&'a EngineEntity>);
type FunctionsByEnd<'a> = HashMap<FunctionEnd<'a>, FunctionAtEnd<'a>>;
type FunctionCount<'a> = (&'a EngineEntity, u64);
type FunctionMeasurements<'a> = IndexMap<&'a str, Option<FunctionCount<'a>>>;
type LineStats<'a> = HashMap<&'a str, Option<BTreeMap<u32, bool>>>;

struct IstanbulState<'a> {
    by_end: FunctionsByEnd<'a>,
    measured: FunctionMeasurements<'a>,
    line_stats: LineStats<'a>,
    output: ProviderOutput,
}

fn statement_entries(entry: &Value) -> Vec<(&Value, Option<u64>)> {
    let counts: HashMap<String, u64> = match entry.get("s") {
        Some(Value::Object(map)) => map
            .iter()
            .filter_map(|(k, v)| Some((k.clone(), v.as_u64()?)))
            .collect(),
        Some(Value::Array(items)) => items
            .iter()
            .enumerate()
            .filter_map(|(i, v)| Some((i.to_string(), v.as_u64()?)))
            .collect(),
        _ => return Vec::new(),
    };
    match entry.get("statementMap") {
        Some(Value::Object(map)) => map
            .iter()
            .map(|(k, loc)| (loc, counts.get(k).copied()))
            .collect(),
        Some(Value::Array(items)) => items
            .iter()
            .enumerate()
            .map(|(i, loc)| (loc, counts.get(&i.to_string()).copied()))
            .collect(),
        _ => Vec::new(),
    }
}

fn invalidate_unassigned_lines<'a>(
    location: &Value,
    file_functions: &[&'a EngineEntity],
    line_stats: &mut LineStats<'a>,
) {
    let line = location["start"]["line"]
        .as_u64()
        .and_then(|line| u32::try_from(line).ok())
        .filter(|line| *line > 0);
    for entity in file_functions.iter().copied().filter(|entity| {
        line.is_none_or(|line| {
            entity.location.line <= line
                && entity
                    .location
                    .end_line
                    .is_none_or(|end_line| line <= end_line)
        })
    }) {
        line_stats.insert(entity.id.as_str(), None);
    }
}

fn collect_statement_lines<'a>(
    entry: &Value,
    file_functions: &[&'a EngineEntity],
    line_stats: &mut LineStats<'a>,
) {
    if file_functions.is_empty() {
        return;
    }
    for (loc, hits) in statement_entries(entry) {
        let Some(point) = position(&loc["start"]) else {
            invalidate_unassigned_lines(loc, file_functions, line_stats);
            continue;
        };
        let spans = file_functions.iter().filter_map(|&entity| {
            let at = &entity.location;
            let start = (at.line, at.column);
            let end = at.end_line.zip(at.end_column)?;
            (start <= point && point < end).then_some((start, end, entity))
        });
        let (Some(start), Some(end)) = (
            spans.clone().map(|s| s.0).max(),
            spans.clone().map(|s| s.1).min(),
        ) else {
            continue;
        };
        let mut matches = spans.filter(|s| (s.0, s.1) == (start, end));
        let Some((_, _, entity)) = matches.next() else {
            continue;
        };
        if matches.next().is_some() {
            continue;
        }
        let slot = line_stats
            .entry(entity.id.as_str())
            .or_insert_with(|| Some(BTreeMap::new()));
        match (slot.as_mut(), hits) {
            (Some(lines), Some(count)) => {
                lines
                    .entry(point.0)
                    .and_modify(|cov| *cov |= count > 0)
                    .or_insert(count > 0);
            }
            _ => *slot = None,
        }
    }
}

fn collect_file<'a>(
    file: String,
    entry: &Value,
    files: &BTreeMap<String, String>,
    mismatched_files: &Option<Vec<String>>,
    state: &mut IstanbulState<'a>,
) {
    if !entry["inputSourceMap"].is_null() {
        gap(
            &mut state.output,
            SOURCE.families,
            Some(&file),
            None,
            format!("Istanbul positions for {file} refer to generated code."),
        );
        return;
    }
    if !files.contains_key(&file) || mismatched_files.iter().flatten().any(|path| path == &file) {
        gap(
            &mut state.output,
            SOURCE.families,
            Some(&file),
            None,
            format!("Istanbul paths or lines do not match {file}."),
        );
        return;
    }
    let mut mapped = false;
    let mut has_functions = false;
    let mut file_functions = Vec::new();
    for (function, hits) in function_counts(entry) {
        has_functions = true;
        let loc = &function["loc"];
        let start = position(&loc["start"]);
        let target = position(&loc["end"]).and_then(|end| {
            state
                .by_end
                .get(&(file.as_str(), end))
                .and_then(|(_, entity)| *entity)
                .filter(|entity| {
                    let at = &entity.location;
                    start.is_some_and(|p| (at.line, at.column) <= p && p < end)
                })
        });
        let Some(entity) = target else {
            continue;
        };
        mapped = true;
        file_functions.push(entity);
        state
            .measured
            .entry(entity.id.as_str())
            .and_modify(|found| *found = None)
            .or_insert(hits.map(|hits| (entity, hits)));
    }
    collect_statement_lines(entry, &file_functions, &mut state.line_stats);
    if has_functions && !mapped {
        gap(
            &mut state.output,
            SOURCE.families,
            Some(&file),
            None,
            format!("Incomplete Istanbul function locations in {file}."),
        );
    }
}

fn collect(capture: &Capture<'_>) -> Result<Option<ProviderOutput>, String> {
    let Some(input) = capture.inputs.measured.and_then(|m| m.coverage.as_ref()) else {
        return Ok(capture
            .inputs
            .runtime
            .and_then(|runtime| v8::collect(capture, runtime)));
    };
    let mut output = ProviderOutput {
        provider: COVERAGE.provider.into(),
        ..ProviderOutput::default()
    };
    let Some(coverage) = input
        .facts
        .as_ref()
        .filter(|_| capture.matches_revision(input))
    else {
        gap(
            &mut output,
            SOURCE.families,
            None,
            None,
            format!(
                "No Istanbul coverage verified for this revision. {}",
                input.status_lines.join(" ")
            ),
        );
        return Ok(Some(output));
    };

    // Istanbul's body and the compiler's declaration can begin at different
    // tokens. Their exclusive ends coincide, even for neighbours on one line.
    let mut by_end = HashMap::new();
    for entity in capture.code.iter().flat_map(|p| &p.entities) {
        if entity.provider == "typescript"
            && (entity.kind == "member"
                || (entity.kind == "declaration"
                    && matches!(entity.subkind.as_deref(), Some("function" | "variable"))))
            && let Some(end) = entity.location.end_line.zip(entity.location.end_column)
        {
            // A function expression and its enclosing variable can end together.
            let function = entity.subkind.as_deref() == Some("function");
            by_end
                .entry((entity.location.file.as_str(), end))
                .and_modify(|(preferred, found)| {
                    if function == *preferred {
                        *found = None;
                    } else if function {
                        *preferred = true;
                        *found = Some(entity);
                    }
                })
                .or_insert((function, Some(entity)));
        }
    }
    let known = capture
        .head
        .inventory
        .iter()
        .chain(capture.head.files.keys())
        .cloned()
        .collect();
    let mut state = IstanbulState {
        by_end,
        measured: IndexMap::new(),
        line_stats: HashMap::new(),
        output,
    };
    for (file, entry) in coverage_files(coverage, &known) {
        collect_file(
            file,
            entry,
            &capture.head.files,
            &input.checks.content.mismatched_files,
            &mut state,
        );
    }
    let IstanbulState {
        measured,
        line_stats,
        mut output,
        ..
    } = state;
    for (id, measurement) in measured {
        let Some((entity, hits)) = measurement else {
            gap(
                &mut output,
                SOURCE.families,
                None,
                Some(id),
                format!("Missing or ambiguous Istanbul count for {id}."),
            );
            continue;
        };
        let mut attrs = json!({"joinKey": entity.id, "hits": hits});
        if let Some(Some(lines)) = line_stats.get(id)
            && !lines.is_empty()
        {
            let covered = lines.values().filter(|&&c| c).count() as u64;
            attrs["coveredLines"] = json!(covered);
            attrs["executableLines"] = json!(lines.len() as u64);
        }
        output.entities.push(EngineEntity {
            id: format!("{}:{}", COVERAGE.provider, entity.id),
            provider: COVERAGE.provider.into(),
            kind: "extension".into(),
            subkind: Some(COVERAGE.kind.into()),
            name: entity.name.clone(),
            qualified_name: entity.qualified_name.clone(),
            exported: None,
            location: entity.location.clone(),
            certainty: "syntax".into(),
            text: None,
            attrs: Some(attrs),
        });
    }
    output.collected.insert(COVERAGE.kind.into());
    Ok(Some(output))
}

#[cfg(test)]
mod tests;
#[cfg(test)]
mod v8_tests;
