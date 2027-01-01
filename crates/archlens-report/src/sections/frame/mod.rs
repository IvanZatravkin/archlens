mod flow;

use crate::anchor_visit::{Anchors, maps, side_of};
use crate::checker::Checker;
pub(super) use crate::section::empty::{FIELDS, query};
use crate::section::{ArrowEvidence, Resolution};
use archlens_report_model::doc::{Raw, RawMap, ReportFileError};
use archlens_report_model::records::{FlowSide, FrameCheckState};
use archlens_report_model::sections::Frame as Model;
use flow::{FrameCheckOptions, check_frame, resolve_frame};

// Unknown keys count towards the frame checker’s own failure total.
pub(super) const KEYS: Option<crate::checker::keys::Kind> = None;

pub(super) type Checked = Option<FrameCheckState>;

pub(super) fn check(checker: &mut Checker<'_>, spec: &Raw) -> Result<Checked, ReportFileError> {
    let facts = checker.facts;
    let engines = checker.engines;
    let get_engine = |side| engines.engine_for(side);
    let mut covered = std::mem::take(&mut checker.covered);
    let checked = check_frame(
        spec,
        facts,
        &mut covered,
        checker,
        FrameCheckOptions {
            get_engine: Some(&get_engine),
        },
    );
    checker.covered.append(&mut covered);
    checked
}

pub(super) fn resolve(
    spec: Option<&Raw>,
    checked: &Checked,
    ctx: &mut Resolution<'_, '_>,
) -> Result<Option<Model>, ReportFileError> {
    Ok(spec
        .and_then(Raw::as_map)
        .zip(checked.as_ref())
        .map(|(spec, state)| resolve_frame(spec, state, ctx.facts, ctx.panels, ctx.snippets)))
}

pub(super) fn arrow_evidence<'a>(
    spec: &'a RawMap,
    checked: &'a Checked,
    side: FlowSide,
) -> Option<ArrowEvidence<'a>> {
    checked
        .as_ref()
        .filter(|state| state.side == side)
        .map(|state| (spec, state))
}

pub(super) fn needs_side(spec: &Raw, side: FlowSide) -> Result<bool, String> {
    // JavaScript uses optional chaining only on the base side.
    if matches!(spec, Raw::Null) {
        return match side {
            FlowSide::Base => Ok(false),
            FlowSide::Head => Err("Cannot read properties of null (reading 'side')".into()),
        };
    }
    let authored = spec.as_map().and_then(|map| side_of(map.get("side")));
    Ok(authored.unwrap_or(FlowSide::Head) == side)
}

pub(super) fn anchors<'a>(frame: &'a RawMap, anchors: &mut Anchors<'_, 'a>) {
    let side = Some(side_of(frame.get("side")).unwrap_or(FlowSide::Head));
    for resource in maps(frame, "resources") {
        anchors.element(resource, side);
    }
    for step in maps(frame, "steps") {
        anchors.element(step, side);
        if let Some(coalesces) = step.get("coalesces").and_then(Raw::as_map) {
            anchors.element(coalesces, side);
        }
        for access in maps(step, "reads").chain(maps(step, "writes")) {
            anchors.element(access, side);
        }
    }
}
