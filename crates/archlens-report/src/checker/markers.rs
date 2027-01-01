//! Whether an element's change marker agrees with what changed, and which contexts reach it.

use archlens_engine::graph::Engine;
use archlens_types::ts_types::EngineEntity;
use indexmap::IndexSet;

use super::Checker;
use crate::engine_access::ResolvedQueryEntity;
use crate::facts::{ProcedureAnchor, anchored_procedure, in_context};
use archlens_report_model::changes::line_limit;
use archlens_report_model::doc::{Raw, RawMap};
use archlens_report_model::records::{FlowSide, ResolvedAnchor};

mod base;
mod enclosing;
mod touches;

const MARKERS: [&str; 3] = ["added", "modified", "moved"];

/// A resolved anchor of an element, with the entity a query anchor selected.
#[derive(Clone)]
pub(super) struct Anchored {
    pub(super) r: ResolvedAnchor,
    pub(super) query: Option<ResolvedQueryEntity>,
}

struct Touch<'t> {
    a: &'t Anchored,
    any: bool,
    all: bool,
    unknown: bool,
}

/// Added against modified: did the anchored symbol, or the file, exist at base?
enum BaseState {
    Existed,
    Absent,
    Unknown(String),
}

pub(super) fn range_label(r: &ResolvedAnchor) -> String {
    let lines = if r.line == r.end_line {
        r.line.to_string()
    } else {
        format!("{}-{}", r.line, r.end_line)
    };
    format!("{}:{lines}@{}", r.file, r.side.as_str())
}

fn labels(touches: &[&Touch<'_>]) -> String {
    touches
        .iter()
        .map(|t| range_label(&t.a.r))
        .collect::<Vec<_>>()
        .join(", ")
}

fn has_clean_rust_module(engine: Option<&Engine>, file: &str) -> bool {
    let Some(engine) = engine else { return false };
    let has_module = engine
        .entities("module")
        .any(|m| m.provider == "rust" && m.location.file == file);
    has_module
        && !engine.read_limits(Some("rust")).any(|l| {
            let location = l.location.as_ref().map_or("", |at| at.file.as_str());
            (l.kind == "not-collected" || l.kind == "parse-error")
                && (location.is_empty()
                    || location == file
                    || l.target_file.as_deref() == Some(file))
        })
}

fn end_line(entity: &EngineEntity) -> u32 {
    entity.location.end_line.unwrap_or(entity.location.line)
}

impl Checker<'_> {
    fn procedure_reached(
        &self,
        side: FlowSide,
        alias: Option<&str>,
        anchor: ProcedureAnchor<'_>,
    ) -> bool {
        let procedure = anchored_procedure(self.facts, side, anchor);
        alias.is_some_and(|alias| {
            in_context(self.facts, side, alias, anchor.file, procedure.as_deref())
        })
    }

    pub(super) fn reached(&self, r: &ResolvedAnchor, alias: Option<&str>) -> bool {
        self.procedure_reached(
            r.side,
            alias,
            ProcedureAnchor {
                file: &r.file,
                line: r.line,
                end_line: r.end_line,
                symbol: r.symbol.as_deref(),
                quote: r.quote.as_deref(),
            },
        )
    }

    /// `boxes` are the picture's boxes by id.
    pub(super) fn check_marker(
        &mut self,
        arrow: bool,
        element: &RawMap,
        anchors: &[Anchored],
        what: &str,
        boxes: &[(Option<&Raw>, &Raw)],
    ) {
        let touches: Vec<Touch<'_>> = anchors.iter().map(|a| self.touch(a)).collect();
        if touches.iter().any(|t| t.unknown) {
            let files: IndexSet<Option<usize>> = touches
                .iter()
                .filter(|t| t.unknown)
                .map(|t| {
                    let index = match t.a.r.side {
                        FlowSide::Head => &self.facts.by_head,
                        FlowSide::Base => &self.facts.by_base,
                    };
                    index.get(&t.a.r.file).copied()
                })
                .collect();
            let limits: Vec<String> = files
                .into_iter()
                .map(|i| line_limit(i.map(|i| &self.facts.changed[i])).unwrap_or_default())
                .collect();
            self.failed(what, limits.join("; "));
            return;
        }
        let marker = element.get("marker");
        let marker = match marker {
            None => None,
            Some(m) => match m.as_str().filter(|m| MARKERS.contains(m)) {
                Some(marker) => Some(marker),
                None => {
                    let message = format!("marker must be {} or absent", MARKERS.join("/"));
                    self.failed(what, message);
                    return;
                }
            },
        };
        if marker != Some("moved") && element.get("moved").is_some_and(Raw::truthy) {
            self.failed(what, "moved: given without marker moved");
        }
        let all: Vec<&Touch<'_>> = touches.iter().collect();
        let heads: Vec<&Touch<'_>> = touches
            .iter()
            .filter(|t| t.a.r.side == FlowSide::Head)
            .collect();
        match marker {
            None => self.check_unmarked(arrow, element, &all, what, boxes),
            Some("added") => self.check_added(&heads, what),
            Some("modified") => {
                let (absent, _, unknown) = self.base_states(&heads, false);
                if !absent.is_empty() {
                    let message = format!(
                        "modified, but {} did not exist at base: use added",
                        self.names(&absent)
                    );
                    self.failed(what, message);
                } else if !unknown.is_empty() {
                    let message =
                        format!("cannot verify modified at base ({})", unknown.join("; "));
                    self.unknown(what, message);
                } else if !all.iter().any(|t| t.any) {
                    let message =
                        format!("modified, but no anchored line changed ({})", labels(&all));
                    self.failed(what, message);
                } else {
                    let changed: Vec<_> = all.iter().copied().filter(|t| t.any).collect();
                    let message = format!(
                        "modified: {} changed in code that existed at base",
                        labels(&changed)
                    );
                    self.passed(what, message);
                }
            }
            Some(_) => self.check_moved(element, &all, what),
        }
    }
}
