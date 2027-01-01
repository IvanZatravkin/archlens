use std::sync::LazyLock;

use archlens_core::js::js_cmp;
use archlens_types::ts_types::{EngineEntity, EngineLocation};
use indexmap::{IndexMap, IndexSet};
use regex::Regex;

use crate::engine_symbol::matches_entity_qualified_name;
use archlens_report_model::doc::{Raw, RawMap};
use archlens_report_model::js_raw::js_string;
use archlens_report_model::records::{FindingLevel, FlowSide, ReportFinding, ResolvedAnchor};

use super::index::{
    CONTAINER_SUBKINDS, CallSideIndex, collect_descendants, end_line_of, overlaps_anchor,
    span_size, spans_overlap_lines, subkind,
};

// @topic report-claim-checking
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LineRange {
    pub file: String,
    pub line: u32,
    pub end_line: u32,
}

// @topic report-claim-checking
#[derive(Clone, Debug, Default)]
pub struct BoxScope {
    pub box_id: String,
    pub entity_ids: IndexSet<String>,
    pub ranges: Vec<LineRange>,
    pub subtracted_entity_ids: IndexSet<String>,
    pub subtracted_ranges: Vec<LineRange>,
    pub files: IndexSet<String>,
    pub is_module_level: bool,
    pub overlapping: bool,
}

// @topic report-claim-checking
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BoxOverlap {
    pub boxes: Vec<String>,
    pub file: String,
    pub detail: String,
}

// @topic report-claim-checking
pub struct BoxScopeResult {
    pub side: FlowSide,
    pub boxes: IndexMap<String, BoxScope>,
    pub overlapping_boxes: IndexSet<String>,
    /// The ids above that stand for a box whose `id` is missing or `null`.
    pub unnamed_boxes: IndexSet<&'static str>,
    pub overlaps: Vec<BoxOverlap>,
    pub findings: Vec<ReportFinding>,
}

struct BoxClaim<'e> {
    box_id: String,
    line: u32,
    end_line: u32,
    root_entity_id: Option<&'e str>,
    is_container: bool,
    is_module_level: bool,
    claimed_entity_ids: IndexSet<&'e str>,
}

type CollectedBoxClaims<'a, 'e> = (
    IndexMap<&'a str, Vec<BoxClaim<'e>>>,
    IndexMap<String, BoxScope>,
    IndexSet<&'static str>,
);

fn matches_anchor_symbol(anchor_symbol: &str, declaration: &EngineEntity) -> bool {
    static KIND_PREFIX: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[a-z][a-z0-9_-]*:").expect("a fixed expression compiles"));
    let raw = match anchor_symbol.split_once('#') {
        Some((file, name)) if !file.is_empty() && !name.is_empty() => name,
        _ => anchor_symbol,
    };
    if matches_entity_qualified_name(declaration, raw) {
        return true;
    }
    // `kind:name`, where the name does not start with a second colon and has no line break.
    KIND_PREFIX.find(raw).is_some_and(|prefix| {
        let name = &raw[prefix.end()..];
        !name.is_empty()
            && !name.starts_with(':')
            && !name.contains(['\n', '\r', '\u{2028}', '\u{2029}'])
            && matches_entity_qualified_name(declaration, name)
    })
}

fn can_subtract(outer: &BoxClaim<'_>, inner: &BoxClaim<'_>) -> bool {
    let strictly_inside = outer.line <= inner.line
        && inner.end_line <= outer.end_line
        && (outer.line < inner.line || inner.end_line < outer.end_line);
    if !strictly_inside {
        return false;
    }
    if outer.is_module_level || outer.is_container {
        return inner.root_entity_id.is_none() || inner.root_entity_id != outer.root_entity_id;
    }
    inner.root_entity_id.is_some() && inner.root_entity_id != outer.root_entity_id
}

/// Box ids as today's warnings list them: nothing for a box whose `id` is missing or `null`.
pub(crate) fn listed_box_ids<'a>(
    ids: impl Iterator<Item = &'a String>,
    unnamed: &IndexSet<&'static str>,
) -> String {
    ids.map(|id| {
        if unnamed.contains(id.as_str()) {
            ""
        } else {
            id
        }
    })
    .collect::<Vec<_>>()
    .join(", ")
}

fn collect_box_claims<'a, 'e>(
    picture: &RawMap,
    anchors_by_box: &'a IndexMap<String, Vec<ResolvedAnchor>>,
    index: &CallSideIndex<'e>,
) -> CollectedBoxClaims<'a, 'e> {
    let mut claims_by_file: IndexMap<&'a str, Vec<BoxClaim<'e>>> = IndexMap::new();
    let mut boxes: IndexMap<String, BoxScope> = IndexMap::new();

    let mut unnamed_boxes: IndexSet<&'static str> = IndexSet::new();
    let authored = picture.get("boxes").and_then(Raw::as_list);
    for element in authored.into_iter().flat_map(|list| &list.items) {
        let id = element.as_map().and_then(|map| map.get("id"));
        match id {
            None => unnamed_boxes.insert("undefined"),
            Some(Raw::Null) => unnamed_boxes.insert("null"),
            Some(_) => false,
        };
        let box_id = js_string(id);
        let mut scope = BoxScope {
            box_id: box_id.clone(),
            ..BoxScope::default()
        };
        for anchor in anchors_by_box
            .get(&box_id)
            .into_iter()
            .flatten()
            .filter(|anchor| anchor.side == index.side)
        {
            scope.files.insert(anchor.file.clone());
            let declarations = index
                .declarations_by_file
                .get(anchor.file.as_str())
                .map(Vec::as_slice)
                .unwrap_or_default();
            let enclosing: Vec<&EngineEntity> = declarations
                .iter()
                .copied()
                .filter(|d| {
                    d.location.line <= anchor.line && end_line_of(&d.location) >= anchor.end_line
                })
                .collect();
            let symbol_matched: Vec<&EngineEntity> =
                match anchor.symbol.as_deref().filter(|symbol| !symbol.is_empty()) {
                    Some(symbol) => enclosing
                        .iter()
                        .copied()
                        .filter(|d| matches_anchor_symbol(symbol, d))
                        .collect(),
                    None => Vec::new(),
                };
            let candidates = if symbol_matched.is_empty() {
                &enclosing
            } else {
                &symbol_matched
            };
            // The first of the smallest spans.
            let narrowest = candidates
                .iter()
                .min_by_key(|candidate| span_size(&candidate.location))
                .copied();

            let mut claim = BoxClaim {
                box_id: box_id.clone(),
                line: anchor.line,
                end_line: anchor.end_line,
                root_entity_id: None,
                is_container: false,
                is_module_level: false,
                claimed_entity_ids: IndexSet::new(),
            };
            if let Some(narrowest) = narrowest {
                claim.is_container = CONTAINER_SUBKINDS.contains(&subkind(narrowest));
                claim.line = narrowest.location.line;
                claim.end_line = end_line_of(&narrowest.location);
                claim.root_entity_id = Some(narrowest.id.as_str());
                claim.claimed_entity_ids =
                    collect_descendants(narrowest.id.as_str(), &index.contains_children);
            } else {
                claim.is_module_level = true;
                scope.is_module_level = true;
                for d in declarations {
                    if overlaps_anchor(&d.location, anchor) {
                        claim
                            .claimed_entity_ids
                            .extend(collect_descendants(d.id.as_str(), &index.contains_children));
                    }
                }
                for site in index
                    .sites_by_file
                    .get(anchor.file.as_str())
                    .into_iter()
                    .flatten()
                {
                    if overlaps_anchor(&site.location, anchor) {
                        claim.claimed_entity_ids.insert(site.id.as_str());
                    }
                }
            }

            scope
                .entity_ids
                .extend(claim.claimed_entity_ids.iter().map(|id| id.to_string()));
            scope.ranges.push(LineRange {
                file: anchor.file.clone(),
                line: claim.line,
                end_line: claim.end_line,
            });
            claims_by_file
                .entry(anchor.file.as_str())
                .or_default()
                .push(claim);
        }
        // A repeated box id keeps its first position and its last scope.
        boxes.insert(box_id, scope);
    }
    (claims_by_file, boxes, unnamed_boxes)
}

fn resolve_box_overlaps<'a, 'e>(
    picture: &RawMap,
    claims_by_file: &IndexMap<&'a str, Vec<BoxClaim<'e>>>,
    boxes: &mut IndexMap<String, BoxScope>,
    unnamed_boxes: &IndexSet<&'static str>,
) -> (Vec<BoxOverlap>, Vec<ReportFinding>, IndexSet<String>) {
    let mut overlaps = Vec::new();
    let mut findings = Vec::new();
    let mut overlapping_boxes: IndexSet<String> = IndexSet::new();
    let mut seen: IndexSet<(String, String, String)> = IndexSet::new();
    let picture_what = format!("picture {}", js_string(picture.get("id")));
    let mut record_overlap = |box_a: &str, box_b: &str, file: &str, line: u32, end_line: u32| {
        let mut sorted = [box_a.to_string(), box_b.to_string()];
        sorted.sort_by(|a, b| js_cmp(a, b));
        if !seen.insert((sorted[0].clone(), sorted[1].clone(), file.to_string())) {
            return;
        }
        overlapping_boxes.insert(box_a.to_string());
        overlapping_boxes.insert(box_b.to_string());
        let span = if line == end_line {
            line.to_string()
        } else {
            format!("{line}-{end_line}")
        };
        // a box without `id` comes last, as a missing value does in today's sort
        let mut shown = sorted.clone();
        if shown[0] == "undefined" && unnamed_boxes.contains("undefined") {
            shown.swap(0, 1);
        }
        let detail = format!(
            "overlapping box claim ({}) at {file}:{span}",
            listed_box_ids(shown.iter(), unnamed_boxes)
        );
        findings.push(ReportFinding {
            level: FindingLevel::Warn,
            what: picture_what.clone(),
            message: detail.clone(),
        });
        overlaps.push(BoxOverlap {
            boxes: sorted.to_vec(),
            file: file.to_string(),
            detail,
        });
    };

    for (&file, claims) in claims_by_file {
        for (i, first) in claims.iter().enumerate() {
            for second in &claims[i + 1..] {
                if first.box_id == second.box_id {
                    continue;
                }
                if first.root_entity_id.is_some() && first.root_entity_id == second.root_entity_id {
                    record_overlap(
                        &first.box_id,
                        &second.box_id,
                        file,
                        first.line,
                        first.end_line,
                    );
                    continue;
                }
                if !spans_overlap_lines(first.line, first.end_line, second.line, second.end_line) {
                    continue;
                }
                let (outer, inner) = if can_subtract(first, second) {
                    (first, second)
                } else if can_subtract(second, first) {
                    (second, first)
                } else {
                    record_overlap(
                        &first.box_id,
                        &second.box_id,
                        file,
                        first.line.max(second.line),
                        first.end_line.min(second.end_line),
                    );
                    continue;
                };
                if let Some(scope) = boxes.get_mut(&outer.box_id) {
                    scope
                        .subtracted_entity_ids
                        .extend(inner.claimed_entity_ids.iter().map(|id| id.to_string()));
                    scope.subtracted_ranges.push(LineRange {
                        file: file.to_string(),
                        line: inner.line,
                        end_line: inner.end_line,
                    });
                }
            }
        }
    }
    (overlaps, findings, overlapping_boxes)
}

// @topic report-claim-checking
/// `picture` is the authored picture map.
pub fn build_box_scopes(
    picture: &RawMap,
    anchors_by_box: &IndexMap<String, Vec<ResolvedAnchor>>,
    index: &CallSideIndex<'_>,
) -> BoxScopeResult {
    let (claims_by_file, mut boxes, unnamed_boxes) =
        collect_box_claims(picture, anchors_by_box, index);
    let (overlaps, findings, overlapping_boxes) =
        resolve_box_overlaps(picture, &claims_by_file, &mut boxes, &unnamed_boxes);
    for (box_id, scope) in &mut boxes {
        scope.overlapping = overlapping_boxes.contains(box_id);
    }

    BoxScopeResult {
        side: index.side,
        boxes,
        overlapping_boxes,
        unnamed_boxes,
        overlaps,
        findings,
    }
}
fn location_in_ranges(file: &str, line: u32, end_line: u32, ranges: &[LineRange]) -> bool {
    ranges
        .iter()
        .any(|r| r.file == file && r.line <= line && end_line <= r.end_line)
}

pub(super) fn entity_owned_by_scope(entity_id: &str, scope: &BoxScope) -> bool {
    scope.entity_ids.contains(entity_id) && !scope.subtracted_entity_ids.contains(entity_id)
}

/// Whether the call or call site is code of the box, outside any box drawn inside it.
pub(super) fn lies_in_scope(
    entity_id: &str,
    location: &EngineLocation,
    scope: Option<&BoxScope>,
) -> bool {
    scope.is_some_and(|scope| {
        entity_owned_by_scope(entity_id, scope) || owns_location(location, scope)
    })
}

// @topic report-claim-checking
pub fn location_owned_by_scope(file: &str, line: u32, end_line: u32, scope: &BoxScope) -> bool {
    location_in_ranges(file, line, end_line, &scope.ranges)
        && !location_in_ranges(file, line, end_line, &scope.subtracted_ranges)
}

pub(super) fn owns_location(location: &EngineLocation, scope: &BoxScope) -> bool {
    location_owned_by_scope(&location.file, location.line, end_line_of(location), scope)
}
