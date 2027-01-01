use std::collections::{HashMap, HashSet};

use archlens_core::connectors::istanbul_coverage::function_counts;
use archlens_types::EngineEntity;
use archlens_types::graph::ProviderOutput;
use archlens_types::languages::{Collector, language_by_id};
use indexmap::IndexMap;
use serde_json::{Map, Value};

use super::{
    Capture, CoverageInput, EndEntry, EndKey, JEST, Match, Slot, cov_gap, emit_measurements,
    function_entity, normalize_path, prepare_input, record_slot, resolve_path,
};

type Pos = (u32, u32);
type EndCandidates<'a> = Vec<(bool, &'a EngineEntity)>;

struct JestIndex<'a> {
    by_end: HashMap<EndKey<'a>, EndEntry<'a>>,
    shared_ends: HashMap<EndKey<'a>, EndCandidates<'a>>,
}

impl<'a> JestIndex<'a> {
    fn from_code(code: &'a [ProviderOutput]) -> Self {
        let mut by_end: HashMap<EndKey<'a>, EndEntry<'a>> = HashMap::new();
        let mut shared_ends: HashMap<EndKey<'a>, EndCandidates<'a>> = HashMap::new();
        for entity in code.iter().flat_map(|p| &p.entities) {
            let is_ts = language_by_id(&entity.provider)
                .is_some_and(|entry| entry.collector == Collector::TypeScript);
            let is_fn = function_entity(entity);
            let eligible = is_ts
                && (is_fn
                    || (entity.kind == "declaration"
                        && entity.subkind.as_deref() == Some("variable")));
            if eligible && let Some(end) = entity.location.end_line.zip(entity.location.end_column)
            {
                let key = (entity.location.file.as_str(), end);
                match by_end.get_mut(&key) {
                    None => {
                        by_end.insert(key, (is_fn, Some(entity)));
                    }
                    Some((pref, found)) => {
                        let list = shared_ends.entry(key).or_insert_with(|| match *found {
                            Some(prev) => vec![(*pref, prev)],
                            None => Vec::new(),
                        });
                        list.push((is_fn, entity));
                        if is_fn == *pref {
                            *found = None;
                        } else if is_fn {
                            *pref = true;
                            *found = Some(entity);
                        }
                    }
                }
            }
        }
        Self {
            by_end,
            shared_ends,
        }
    }

    fn lookup(&self, rel: &str, anchor: Pos, end: Pos) -> Match<'a> {
        let key = (rel, end);
        if let Some(candidates) = self.shared_ends.get(&key) {
            return pick_innermost(candidates, anchor);
        }
        let Some((_, target)) = self.by_end.get(&key) else {
            return Match::None;
        };
        match *target {
            Some(entity) if (entity.location.line, entity.location.column) <= anchor => {
                Match::One(entity)
            }
            Some(_) => Match::None,
            None => Match::Ambiguous,
        }
    }
}

fn pick_innermost<'a>(candidates: &[(bool, &'a EngineEntity)], anchor: Pos) -> Match<'a> {
    let matched: Vec<_> = candidates
        .iter()
        .copied()
        .filter(|(_, e)| (e.location.line, e.location.column) <= anchor)
        .collect();
    let Some(best_start) = matched
        .iter()
        .map(|(_, e)| (e.location.line, e.location.column))
        .max()
    else {
        return Match::None;
    };
    let mut best: Option<(bool, &'a EngineEntity)> = None;
    let mut ambiguous = false;
    for (is_fn, e) in matched
        .into_iter()
        .filter(|(_, e)| (e.location.line, e.location.column) == best_start)
    {
        match best {
            None => best = Some((is_fn, e)),
            Some((pref, _)) if is_fn && !pref => {
                best = Some((true, e));
                ambiguous = false;
            }
            Some((pref, _)) if is_fn == pref => ambiguous = true,
            Some(_) => {}
        }
    }
    if ambiguous {
        Match::Ambiguous
    } else {
        best.map_or(Match::None, |(_, e)| Match::One(e))
    }
}

fn strip_cr(line: &str) -> &str {
    line.strip_suffix('\r').unwrap_or(line)
}

fn byte_at_pos(lines: &[&str], pos: Pos) -> Option<(usize, usize)> {
    let line_idx = usize::try_from(pos.0.checked_sub(1)?).ok()?;
    let line = strip_cr(lines.get(line_idx)?);
    let mut col = 1u32;
    for (byte_idx, ch) in line.char_indices() {
        if col == pos.1 {
            return Some((line_idx, byte_idx));
        }
        col = col.checked_add(u32::try_from(ch.len_utf16()).ok()?)?;
    }
    (col == pos.1).then_some((line_idx, line.len()))
}

fn pos_at_byte(lines: &[&str], line_idx: usize, byte_idx: usize) -> Option<Pos> {
    let line = u32::try_from(line_idx).ok()?.checked_add(1)?;
    let col = strip_cr(lines.get(line_idx)?)
        .get(..byte_idx)?
        .chars()
        .try_fold(1u32, |acc, c| {
            acc.checked_add(u32::try_from(c.len_utf16()).ok()?)
        })?;
    Some((line, col))
}

fn prev_char(lines: &[&str], mut li: usize, mut bi: usize) -> Option<(usize, usize, char)> {
    loop {
        if bi > 0 {
            let line = strip_cr(lines[li]);
            let ch = line[..bi].chars().next_back()?;
            return Some((li, bi - ch.len_utf8(), ch));
        }
        if li == 0 {
            return None;
        }
        li -= 1;
        bi = strip_cr(lines[li]).len();
    }
}

fn next_char(lines: &[&str], mut li: usize, mut bi: usize) -> Option<(char, usize, usize)> {
    loop {
        let line = strip_cr(lines[li]);
        if bi < line.len() {
            let ch = line[bi..].chars().next()?;
            return Some((ch, li, bi + ch.len_utf8()));
        }
        if li + 1 >= lines.len() {
            return None;
        }
        li += 1;
        bi = 0;
    }
}

// Reconcile parenthesized concise arrow bodies `=> (expr)`: Babel reports `loc`
// inside the wrapping parens, while the TypeScript declaration ends after them.
fn unwrap_arrow_body_parens(lines: &[&str], start: Pos, end: Pos) -> Option<Pos> {
    let (mut sl, mut sb) = byte_at_pos(lines, start)?;
    let (mut el, mut eb) = byte_at_pos(lines, end)?;
    let mut open = 0usize;
    loop {
        let (nli, nbi, ch) = prev_char(lines, sl, sb)?;
        if ch.is_whitespace() {
            (sl, sb) = (nli, nbi);
            continue;
        }
        if ch == '(' {
            open += 1;
            (sl, sb) = (nli, nbi);
            continue;
        }
        if ch == '>' && matches!(prev_char(lines, nli, nbi), Some((_, _, '='))) {
            break;
        }
        return None;
    }
    if open == 0 {
        return None;
    }
    for _ in 0..open {
        let mut cur = next_char(lines, el, eb)?;
        while cur.0.is_whitespace() {
            cur = next_char(lines, cur.1, cur.2)?;
        }
        if cur.0 != ')' {
            return None;
        }
        (el, eb) = (cur.1, cur.2);
    }
    pos_at_byte(lines, el, eb)
}

fn jest_gap(out: &mut ProviderOutput, rel: Option<&str>, subject: Option<&str>, detail: String) {
    cov_gap(out, JEST, rel, subject, detail);
}

fn jest_pos(value: &Value, file_lines: u32) -> Option<Pos> {
    let line = u32::try_from(value.get("line")?.as_u64()?).ok()?;
    let col = u32::try_from(value.get("column")?.as_u64()?).ok()?;
    (line > 0 && line <= file_lines).then_some((line, col.checked_add(1)?))
}

fn resolve_jest_entries<'a>(
    capture: &Capture<'_>,
    root: &str,
    map: &'a Map<String, Value>,
    out: &mut ProviderOutput,
) -> (Vec<(String, &'a Value)>, HashMap<String, usize>) {
    let (mut seen, mut resolved, mut counts) =
        (HashSet::new(), Vec::new(), HashMap::<String, usize>::new());
    for (raw_key, entry) in map {
        if !entry.is_object() {
            let msg = format!("Malformed Jest coverage entry for {raw_key}.");
            jest_gap(out, None, None, msg);
            continue;
        }
        if entry.get("inputSourceMap").is_some_and(|v| !v.is_null()) {
            let msg = format!("Jest coverage positions for {raw_key} refer to generated code.");
            jest_gap(out, None, None, msg);
            continue;
        }
        let declared = match entry.get("path") {
            Some(Value::String(p)) if !p.is_empty() => {
                let agree = raw_key == p
                    || matches!(
                        (normalize_path(raw_key), normalize_path(p)),
                        (Some(k), Some(dp)) if k == dp
                    );
                if !agree {
                    let msg = format!("Jest coverage key {raw_key} disagrees with entry path {p}.");
                    jest_gap(out, None, None, msg);
                    continue;
                }
                p.as_str()
            }
            Some(Value::Null) | None => raw_key.as_str(),
            Some(_) => {
                jest_gap(
                    out,
                    None,
                    None,
                    format!("Malformed Jest path field for {raw_key}."),
                );
                continue;
            }
        };
        if let Some(rel) = resolve_path(capture, root, declared, JEST, out, &mut seen) {
            *counts.entry(rel.clone()).or_default() += 1;
            resolved.push((rel, entry));
        }
    }
    (resolved, counts)
}

pub(super) fn collect_jest(capture: &Capture<'_>, input: &CoverageInput, out: &mut ProviderOutput) {
    let Some((json, root)) = prepare_input(capture, input, JEST, out) else {
        return;
    };
    let Some(map) = json.as_object().filter(|m| {
        !m.is_empty() && m.get("type").and_then(Value::as_str) != Some("llvm.coverage.json.export")
    }) else {
        let path = &input.path;
        let msg = format!("Input {path} is not a non-empty Jest coverage-final.json object.");
        jest_gap(out, None, None, msg);
        return;
    };
    let (resolved, counts) = resolve_jest_entries(capture, &root, map, out);
    let index = JestIndex::from_code(capture.code);
    let (mut measured, mut parsed, mut dup_gaps) = (IndexMap::new(), false, HashSet::new());
    for (rel, entry) in resolved {
        if counts[&rel] > 1 {
            if dup_gaps.insert(rel.clone()) {
                let msg = format!("Duplicate Jest coverage entries resolve to {rel}.");
                jest_gap(out, Some(&rel), None, msg);
            }
            continue;
        }
        let source = capture.head.files[&rel].as_str();
        if collect_jest_file(&rel, source, entry, &index, out, &mut measured) {
            parsed = true;
        }
    }
    if parsed {
        out.collected.insert(JEST.kind.into());
    }
    emit_measurements(out, JEST, measured);
}

fn match_jest_fn<'a, 'b>(
    rel: &str,
    source: &'b str,
    file_lines: u32,
    func: &Value,
    index: &JestIndex<'a>,
    lines: &mut Option<Vec<&'b str>>,
) -> Result<&'a EngineEntity, String> {
    let loc = &func["loc"];
    let (Some(start), Some(end)) = (
        jest_pos(&loc["start"], file_lines),
        jest_pos(&loc["end"], file_lines),
    ) else {
        return Err(format!("Invalid Jest function location in {rel}."));
    };
    if start >= end {
        return Err(format!("Empty or inverted Jest function range in {rel}."));
    }
    let anchor = match func.get("decl") {
        None | Some(Value::Null) => start,
        Some(decl) => match jest_pos(&decl["start"], file_lines) {
            Some(ds) if ds <= start => ds,
            _ => {
                return Err(format!(
                    "Invalid Jest function declaration location in {rel}."
                ));
            }
        },
    };
    let matched = match index.lookup(rel, anchor, end) {
        Match::None => {
            let text = lines.get_or_insert_with(|| source.split('\n').collect());
            match unwrap_arrow_body_parens(text, start, end) {
                Some(paren_end) => index.lookup(rel, anchor, paren_end),
                None => Match::None,
            }
        }
        other => other,
    };
    match matched {
        Match::One(entity) => Ok(entity),
        Match::None => Err(format!("No captured function matches Jest range in {rel}.")),
        Match::Ambiguous => Err(format!(
            "Ambiguous captured functions share end position in {rel}."
        )),
    }
}

fn collect_jest_file<'a>(
    rel: &str,
    source: &str,
    entry: &Value,
    index: &JestIndex<'a>,
    out: &mut ProviderOutput,
    measured: &mut IndexMap<&'a str, Slot<'a>>,
) -> bool {
    let fn_len = match entry.get("fnMap") {
        Some(Value::Object(m)) => m.len(),
        Some(Value::Array(a)) => a.len(),
        _ => {
            jest_gap(
                out,
                Some(rel),
                None,
                format!("Missing or malformed Jest fnMap in {rel}."),
            );
            return false;
        }
    };
    if fn_len > 0 && !matches!(entry.get("f"), Some(Value::Object(_) | Value::Array(_))) {
        jest_gap(
            out,
            Some(rel),
            None,
            format!("Missing or malformed Jest f counts in {rel}."),
        );
        return false;
    }
    let file_lines = u32::try_from(source.lines().count()).unwrap_or(u32::MAX);
    let mut lines: Option<Vec<&str>> = None;
    for (func, hits) in function_counts(entry) {
        let entity = match match_jest_fn(rel, source, file_lines, func, index, &mut lines) {
            Ok(entity) => entity,
            Err(detail) => {
                jest_gap(out, Some(rel), None, detail);
                continue;
            }
        };
        if hits.is_none() {
            let id = &entity.id;
            let msg = format!("Missing or invalid Jest hit count for {id} in {rel}.");
            jest_gap(out, Some(rel), Some(id), msg);
        }
        record_slot(measured, entity, hits);
    }
    true
}
