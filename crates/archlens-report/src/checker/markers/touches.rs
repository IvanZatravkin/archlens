use std::collections::BTreeSet;

use indexmap::IndexSet;

use super::super::Checker;
use super::super::keys::{lookup, prop};
use super::{Anchored, BaseState, Touch, has_clean_rust_module, labels};
use crate::facts::{ChangedLines, changed_lines, deletion_points};
use archlens_report_model::doc::{Raw, RawMap};
use archlens_report_model::records::{FlowSide, ResolvedAnchor};

impl Checker<'_> {
    pub(super) fn touch<'t>(&self, a: &'t Anchored) -> Touch<'t> {
        let r = &a.r;
        let changed = changed_lines(self.facts, r.side, &r.file);
        if changed == ChangedLines::Unknown {
            return Touch {
                a,
                any: false,
                all: false,
                unknown: true,
            };
        }
        let points = match r.side {
            FlowSide::Head => deletion_points(self.facts, &r.file),
            FlowSide::Base => BTreeSet::new(),
        };
        let mut lines = r.line..=r.end_line;
        let (any, all) = match &changed {
            ChangedLines::Lines(set) => (
                lines
                    .clone()
                    .any(|i| set.contains(&i) || points.contains(&i)),
                lines.all(|i| set.contains(&i)),
            ),
            _ => (r.end_line >= r.line, true),
        };
        Touch {
            a,
            any,
            all,
            unknown: false,
        }
    }

    /// The absent and existing anchors, and why the others cannot be told apart.
    pub(super) fn base_states<'t>(
        &mut self,
        heads: &[&Touch<'t>],
        for_added: bool,
    ) -> (Vec<&'t Anchored>, usize, Vec<String>) {
        let (mut absent, mut existed, mut unknown) = (Vec::new(), 0, Vec::new());
        for t in heads {
            let state = if for_added {
                self.existed_at_base_for_added(t.a)
            } else {
                self.existed_at_base(&t.a.r)
            };
            match state {
                BaseState::Absent => absent.push(t.a),
                BaseState::Existed => existed += 1,
                BaseState::Unknown(reason) => {
                    unknown.push(format!("{}: {reason}", self.what_existed(t.a)));
                }
            }
        }
        (absent, existed, unknown)
    }

    /// The names of `anchors`, each once.
    pub(super) fn names(&self, anchors: &[&Anchored]) -> String {
        let names: IndexSet<String> = anchors.iter().map(|a| self.what_existed(a)).collect();
        names.into_iter().collect::<Vec<_>>().join(", ")
    }

    pub(super) fn check_unmarked(
        &mut self,
        arrow: bool,
        element: &RawMap,
        all: &[&Touch<'_>],
        what: &str,
        boxes: &[(Option<&Raw>, &Raw)],
    ) {
        let mut hits: Vec<&Touch<'_>> = all.iter().copied().filter(|t| t.any).collect();
        if arrow {
            // An unmarked arrow may run through changed code a marked endpoint box already shows.
            let shown: Vec<&ResolvedAnchor> = ["from", "to"]
                .iter()
                .filter_map(|end| lookup(boxes, element.get(end)).copied())
                .filter(|b| prop(b, "marker").is_some_and(Raw::truthy))
                .filter_map(|b| b.as_map())
                .filter_map(|b| self.elements.get(&b.id))
                .flat_map(|e| &e.anchors)
                .collect();
            hits.retain(|t| {
                let r = &t.a.r;
                !shown.iter().any(|e| {
                    e.side == r.side
                        && e.file == r.file
                        && e.line <= r.line
                        && r.end_line <= e.end_line
                })
            });
        }
        if !hits.is_empty() {
            let message = format!("unmarked, but anchored code changed: {}", labels(&hits));
            self.failed(what, message);
        } else if all.iter().any(|t| t.any) {
            let message = format!(
                "unmarked; its changed lines are shown by a marked endpoint box ({})",
                labels(all)
            );
            self.passed(what, message);
        } else {
            let message = format!("unmarked; anchors unchanged ({})", labels(all));
            self.passed(what, message);
        }
    }

    pub(super) fn check_added(&mut self, heads: &[&Touch<'_>], what: &str) {
        let partial: Vec<_> = heads.iter().copied().filter(|t| !t.all).collect();
        if heads.is_empty() {
            self.failed(what, "added needs at least one head anchor");
            return;
        }
        if !partial.is_empty() {
            let message = format!(
                "added, but these head lines are not all new: {}",
                labels(&partial)
            );
            self.failed(what, message);
            return;
        }
        let (absent, existed, unknown) = self.base_states(heads, true);
        if existed == heads.len() {
            let names: Vec<String> = heads.iter().map(|t| self.what_existed(t.a)).collect();
            let message = format!(
                "added, but every anchored symbol or file existed at base ({}): use modified",
                names.join(", ")
            );
            self.failed(what, message);
        } else if !unknown.is_empty() {
            let unavailable = heads.iter().any(|t| {
                t.a.r.file.ends_with(".rs") && {
                    let base = self.engines.engine_for(FlowSide::Base);
                    !has_clean_rust_module(base.as_deref(), self.base_file_of(&t.a.r.file))
                }
            });
            if unavailable {
                self.failed(
                    what,
                    "added, but base Rust facts are unavailable; use modified",
                );
            }
            let message = format!("cannot verify added at base ({})", unknown.join("; "));
            self.unknown(what, message);
        } else {
            let message = format!(
                "added: {} new at head; {} all new lines",
                self.names(&absent),
                labels(heads)
            );
            self.passed(what, message);
        }
    }

    pub(super) fn check_moved(&mut self, element: &RawMap, all: &[&Touch<'_>], what: &str) {
        let moved = element.get("moved");
        let context = |key: &str| {
            let lane = moved.and_then(|m| prop(m, key));
            // `lanes.get(el.moved?.from ?? '')`.
            let empty = Raw::Str(String::new());
            let id = lane.filter(|l| **l != Raw::Null).unwrap_or(&empty);
            self.lane_context(Some(id)).filter(|c| c.truthy())
        };
        let (from, to) = (context("from"), context("to"));
        let (Some(from), Some(to)) = (from, to) else {
            self.failed(
                what,
                "moved needs moved.from and moved.to naming two lanes with different contexts",
            );
            return;
        };
        if archlens_report_model::js_raw::strict_eq(Some(from), Some(to)) {
            self.failed(
                what,
                "moved needs moved.from and moved.to naming two lanes with different contexts",
            );
            return;
        }
        let at = |side: FlowSide, alias: Option<&str>| -> Vec<&Touch<'_>> {
            all.iter()
                .copied()
                .filter(|t| t.a.r.side == side && self.reached(&t.a.r, alias))
                .collect()
        };
        let base = at(FlowSide::Base, from.as_str());
        let head = at(FlowSide::Head, to.as_str());
        let (from, to_name) = (
            archlens_report_model::js_raw::js_string(Some(from)),
            archlens_report_model::js_raw::js_string(Some(to)),
        );
        if base.is_empty() {
            let message = format!("moved: no base anchor in code reached by {from} at base");
            self.failed(what, message);
        } else if head.is_empty() {
            let message = format!("moved: no head anchor in code reached by {to_name} at head");
            self.failed(what, message);
        } else if !all.iter().any(|t| t.any)
            && head
                .iter()
                .all(|t| self.reached_at_base(&t.a.r, to.as_str()))
        {
            self.failed(
                what,
                "moved: neither the code nor its context membership changed",
            );
        } else {
            let message = format!(
                "moved {from} -> {to_name}: {} -> {}",
                labels(&base),
                labels(&head)
            );
            self.passed(what, message);
        }
    }
}
