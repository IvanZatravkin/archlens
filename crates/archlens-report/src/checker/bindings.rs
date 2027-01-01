//! Binding and execution-lane validation for authored reports.

use archlens_core::js;

use super::Checker;
use super::keys::{Kind, prop};
use super::markers;
use archlens_report_model::doc::{Raw, ReportFileError};
use archlens_report_model::js_raw::{js_string, optional_list, unreadable};
use archlens_report_model::records::{FlowSide, REPORT_FORMAT};

impl Checker<'_> {
    /// Records whether the report is bound to this review; a report bound to another stops here.
    pub(crate) fn check_binding(&mut self) -> bool {
        let root = &self.doc.root;
        let review = &self.facts.data.review;
        let revision = |value: &Option<String>| match value.as_deref() {
            Some(revision) if !revision.is_empty() => revision.to_string(),
            _ => "directory".to_string(),
        };
        let base = revision(&review.base.revision);
        let head = revision(&review.head.revision);
        let short = |revision: &str| js::utf16_slice(revision, 0, Some(9));
        if root.get("format").and_then(Raw::as_str) != Some(REPORT_FORMAT) {
            self.failed("report", format!("format must be {REPORT_FORMAT}"));
        }
        if self.single {
            if root.contains_key("baseRevision") || root.contains_key("headRevision") {
                self.failed(
                    "report",
                    "revision replaces baseRevision and headRevision; declare one binding, not both",
                );
                return false;
            }
            if base != head {
                let message = format!(
                    "single-revision report needs a review of one revision, but this review compares base {} with head {}; run it without --base, or with --base set to the head revision",
                    short(&base),
                    short(&head)
                );
                self.failed("report", message);
                return false;
            }
        }
        let fingerprint = review.fingerprint.as_str();
        // A single-revision report binds to its revision, and to a fingerprint only when it
        // declares one.
        let bindings: Vec<(&str, &str)> = if !self.single {
            vec![
                ("baseRevision", &base),
                ("headRevision", &head),
                ("fingerprint", fingerprint),
            ]
        } else if root.contains_key("fingerprint") {
            vec![("revision", &head), ("fingerprint", fingerprint)]
        } else {
            vec![("revision", &head)]
        };
        let mismatch: Vec<_> = bindings
            .into_iter()
            .filter(|(key, actual)| root.get(key).and_then(Raw::as_str) != Some(actual))
            .collect();
        if !mismatch.is_empty() {
            let declared: Vec<String> = mismatch
                .iter()
                .map(|&(key, _)| match root.get(key) {
                    None if key == "fingerprint" => {
                        "missing fingerprint (copy it from line 3 of facts output)".to_string()
                    }
                    value => format!("{key} {}", js_string(value)),
                })
                .collect();
            let actual: Vec<String> = mismatch
                .iter()
                .map(|(key, actual)| format!("{key} {actual}"))
                .collect();
            let message = format!(
                "bound to {} but the review is {}",
                declared.join(", "),
                actual.join(", ")
            );
            self.failed("report", message);
            return false;
        }
        let message = if self.single {
            let fingerprint = if root.contains_key("fingerprint") {
                ", fingerprint matches"
            } else {
                ""
            };
            format!("bound to revision {}{fingerprint}", short(&head))
        } else {
            format!(
                "bound to {}..{}, fingerprint matches",
                short(&base),
                short(&head)
            )
        };
        self.passed("report", message);
        true
    }

    pub(super) fn check_lanes(&mut self) -> Result<(), ReportFileError> {
        let authored = optional_list(self.doc.root.get("lanes"), "(doc.lanes ?? [])", "map")?;
        for lane in authored {
            if *lane == Raw::Null {
                return Err(unreadable(Some(lane), "id"));
            }
            self.lanes.push((prop(lane, "id"), lane));
        }
        for lane in authored {
            let id = js_string(prop(lane, "id"));
            let what = format!("lane {id}");
            self.keys(Kind::Lane, Some(lane), &what);
            let context = prop(lane, "context").filter(|c| c.truthy());
            if let Some(context) = context {
                let known = context.as_str().is_some_and(|alias| {
                    self.facts.base.aliases.contains(alias)
                        || self.facts.head.aliases.contains(alias)
                });
                if !known {
                    let message = format!(
                        "context \"{}\" is not an execution context of the review",
                        js_string(Some(context))
                    );
                    self.failed(&what, message);
                }
            }
            let anchor = prop(lane, "anchor").filter(|a| a.truthy());
            let resolved = anchor.and_then(|anchor| self.resolve(Some(anchor), &what));
            let side = resolved.as_ref().map_or(FlowSide::Head, |r| r.side);
            self.captions_of(Kind::Lane, Some(lane), Some(side.as_str()), &what);
            self.lane_anchors.insert(id, resolved.clone());
            if anchor.is_none() {
                self.failed(
                    &what,
                    "unanchored: a lane needs an anchor at the code that creates it",
                );
            } else if let Some(resolved) = resolved {
                let context = match context {
                    Some(context) => format!(", context {}", js_string(Some(context))),
                    None => ", no execution context (authored lane)".to_string(),
                };
                self.passed(
                    &what,
                    format!("anchored at {}{context}", markers::range_label(&resolved)),
                );
            }
        }
        Ok(())
    }
}
