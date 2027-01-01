use std::collections::{HashMap, HashSet};

use archlens_types::EngineEntity;
use archlens_types::graph::ProviderOutput;
use archlens_types::languages::{Collector, language_by_id};
use indexmap::IndexMap;
use serde_json::Value;

use super::llvm_match::{find_fn_body_open, is_rust_closure_or_coroutine};
use super::{
    Capture, CoverageInput, LLVM, Match, Slot, cov_gap, emit_measurements, function_entity,
    prepare_input, record_slot, resolve_path,
};

fn coord(region: &[Value], idx: usize, err: &'static str) -> Result<u32, &'static str> {
    region[idx]
        .as_u64()
        .and_then(|n| u32::try_from(n).ok())
        .ok_or(err)
}

type Pos = (u32, u32);
type Span = (Pos, Pos);

fn llvm_pos_utf16(lines: &[&str], line: u32, col: u32) -> Option<Pos> {
    if line == 0 || col == 0 {
        return None;
    }
    let raw = lines.get(usize::try_from(line - 1).ok()?)?;
    let prefix = raw
        .strip_suffix('\r')
        .unwrap_or(raw)
        .get(..usize::try_from(col - 1).ok()?)?;
    let col_utf16 = prefix.chars().try_fold(1u32, |acc, c| {
        acc.checked_add(u32::try_from(c.len_utf16()).ok()?)
    })?;
    Some((line, col_utf16))
}

fn llvm_region_span(
    regions: &[Value],
    filename_count: usize,
    lines: &[&str],
) -> Result<Span, &'static str> {
    let mut bounds: Option<Span> = None;
    for region in regions {
        let r = region
            .as_array()
            .ok_or("Malformed llvm-cov region entry.")?;
        if r.len() < 6 {
            return Err("Truncated llvm-cov region entry.");
        }
        let file_id = r[5]
            .as_u64()
            .and_then(|n| usize::try_from(n).ok())
            .filter(|&id| id < filename_count)
            .ok_or("Invalid llvm-cov region file id.")?;
        if r.len() >= 8 && r[7].as_u64().ok_or("Invalid llvm-cov region kind.")? != 0 {
            continue;
        }
        if file_id != 0 {
            continue;
        }
        if r[4].as_u64().is_none() {
            return Err("Invalid llvm-cov region execution count.");
        }
        let start = llvm_pos_utf16(
            lines,
            coord(r, 0, "Invalid region start line.")?,
            coord(r, 1, "Invalid region start column.")?,
        )
        .ok_or("llvm-cov region start out of bounds.")?;
        let end = llvm_pos_utf16(
            lines,
            coord(r, 2, "Invalid region end line.")?,
            coord(r, 3, "Invalid region end column.")?,
        )
        .ok_or("llvm-cov region end out of bounds.")?;
        if start >= end {
            return Err("llvm-cov region range is empty or inverted.");
        }
        bounds = Some(match bounds {
            None => (start, end),
            Some((cs, ce)) => (cs.min(start), ce.max(end)),
        });
    }
    bounds.ok_or("llvm-cov function has no code region in its definition file.")
}

fn innermost_containing<'a>(
    candidates: &[&'a EngineEntity],
    lines: &[&str],
    start: Pos,
    end: Pos,
) -> Match<'a> {
    let matched: Vec<_> = candidates
        .iter()
        .filter_map(|&e| {
            let es = (e.location.line, e.location.column);
            let ee = e.location.end_line.zip(e.location.end_column)?;
            if !(es <= start && end <= ee) {
                return None;
            }
            let valid_start = match find_fn_body_open(lines, es, ee) {
                Some(body_open) => start <= body_open,
                None => start == es,
            };
            valid_start.then_some((es, ee, e))
        })
        .collect();
    let (Some(bs), Some(be)) = (
        matched.iter().map(|s| s.0).max(),
        matched.iter().map(|s| s.1).min(),
    ) else {
        return Match::None;
    };
    let mut hits = matched.into_iter().filter(|s| (s.0, s.1) == (bs, be));
    match (hits.next(), hits.next()) {
        (Some((_, _, e)), None) => Match::One(e),
        _ => Match::Ambiguous,
    }
}

pub(super) fn collect_llvm(capture: &Capture<'_>, input: &CoverageInput, out: &mut ProviderOutput) {
    let Some((json, root)) = prepare_input(capture, input, LLVM, out) else {
        return;
    };
    if json.get("type").and_then(Value::as_str) != Some("llvm.coverage.json.export") {
        cov_gap(
            out,
            LLVM,
            None,
            None,
            format!("Input {} is not an llvm-cov JSON export.", input.path),
        );
        return;
    }
    let Some(data) = json
        .get("data")
        .and_then(Value::as_array)
        .filter(|d| !d.is_empty())
    else {
        cov_gap(
            out,
            LLVM,
            None,
            None,
            format!("llvm-cov export {} contains no data entries.", input.path),
        );
        return;
    };
    let mut by_file: HashMap<&str, Vec<&EngineEntity>> = HashMap::new();
    for entity in capture.code.iter().flat_map(|p| &p.entities).filter(|e| {
        language_by_id(&e.provider).is_some_and(|lang| lang.collector == Collector::Rust)
            && function_entity(e)
    }) {
        by_file
            .entry(entity.location.file.as_str())
            .or_default()
            .push(entity);
    }
    let (mut seen, mut measured, mut parsed) = (HashSet::new(), IndexMap::new(), false);
    for entry in data {
        match entry.get("files") {
            Some(Value::Array(files)) => {
                for f in files {
                    if let Some(name) = f.get("filename").and_then(Value::as_str) {
                        resolve_path(capture, &root, name, LLVM, out, &mut seen);
                    }
                }
            }
            Some(Value::Null) | None => {}
            Some(_) => cov_gap(
                out,
                LLVM,
                None,
                None,
                format!("Malformed files list in llvm-cov export {}.", input.path),
            ),
        }
        let Some(functions) = entry.get("functions").and_then(Value::as_array) else {
            cov_gap(
                out,
                LLVM,
                None,
                None,
                format!("Missing functions array in llvm-cov export {}.", input.path),
            );
            continue;
        };
        parsed = true;
        for func in functions {
            record_llvm_fn(
                capture,
                &root,
                func,
                &by_file,
                out,
                &mut seen,
                &mut measured,
            );
        }
    }
    if parsed {
        out.collected.insert(LLVM.kind.into());
    }
    emit_measurements(out, LLVM, measured);
}

fn record_llvm_fn<'a>(
    capture: &Capture<'_>,
    root: &str,
    func: &Value,
    by_file: &HashMap<&str, Vec<&'a EngineEntity>>,
    out: &mut ProviderOutput,
    seen: &mut HashSet<String>,
    measured: &mut IndexMap<&'a str, Slot<'a>>,
) {
    let Some(filenames) = func
        .get("filenames")
        .and_then(Value::as_array)
        .filter(|i| !i.is_empty())
        .and_then(|i| i.iter().map(Value::as_str).collect::<Option<Vec<_>>>())
    else {
        cov_gap(
            out,
            LLVM,
            None,
            None,
            "Malformed llvm-cov function filenames.".into(),
        );
        return;
    };
    let Some(rel) = resolve_path(capture, root, filenames[0], LLVM, out, seen) else {
        return;
    };
    let label = func
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("<unnamed>");
    if is_rust_closure_or_coroutine(label) {
        cov_gap(
            out,
            LLVM,
            Some(&rel),
            None,
            format!("Unlinked llvm-cov closure coverage for {label} in {rel}."),
        );
        return;
    }
    let Some(hits) = func.get("count").and_then(Value::as_u64) else {
        cov_gap(
            out,
            LLVM,
            Some(&rel),
            None,
            format!("Missing or invalid llvm-cov count for {label} in {rel}."),
        );
        return;
    };
    let Some(regions) = func
        .get("regions")
        .and_then(Value::as_array)
        .filter(|r| !r.is_empty())
    else {
        cov_gap(
            out,
            LLVM,
            Some(&rel),
            None,
            format!("Missing llvm-cov regions for {label} in {rel}."),
        );
        return;
    };
    let lines: Vec<&str> = capture.head.files[&rel].split('\n').collect();
    let (start, end) = match llvm_region_span(regions, filenames.len(), &lines) {
        Ok(span) => span,
        Err(detail) => {
            cov_gap(
                out,
                LLVM,
                Some(&rel),
                None,
                format!("{detail} ({label} in {rel})"),
            );
            return;
        }
    };
    let candidates = by_file.get(rel.as_str()).map(Vec::as_slice).unwrap_or(&[]);
    match innermost_containing(candidates, &lines, start, end) {
        Match::One(entity) => record_slot(measured, entity, Some(hits)),
        Match::None => cov_gap(
            out,
            LLVM,
            Some(&rel),
            None,
            format!("No captured Rust function encloses llvm-cov range for {label} in {rel}."),
        ),
        Match::Ambiguous => cov_gap(
            out,
            LLVM,
            Some(&rel),
            None,
            format!("Ambiguous Rust function range for {label} in {rel}."),
        ),
    }
}
