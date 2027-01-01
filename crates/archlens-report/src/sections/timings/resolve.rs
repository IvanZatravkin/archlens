mod tracks;

use crate::checker::source_path_of;
use crate::facts::ReportFacts;
use crate::resolution::measured::{revision_detail_of, revision_status_of};
use crate::resolution::{SnippetSource, maps, non_null, panel, truthy, truthy_text};
use archlens_report_model::doc::{Raw, RawMap, ReportFileError};
use archlens_report_model::js_raw::{js_string, required_list};
use archlens_report_model::records::{
    FlowSide, InputRevisionStatus, PanelKind, ReportPanel, ReportTimingPanelInfo, TimingPanelKind,
    TimingStatus, TimingUnit,
};
use archlens_report_model::sections::{ReportTimingSide, ReportTimingTrack, ReportTimings};

fn unit_us(unit: TimingUnit) -> f64 {
    match unit {
        TimingUnit::Us => 1.0,
        TimingUnit::Ms => 1_000.0,
        TimingUnit::S => 1_000_000.0,
    }
}

fn unit_label(unit: TimingUnit) -> &'static str {
    match unit {
        TimingUnit::Us => "µs",
        TimingUnit::Ms => "ms",
        TimingUnit::S => "s",
    }
}

fn nice_ticks_us(max_us: f64, unit: TimingUnit) -> Vec<f64> {
    let scale = unit_us(unit);
    let max = max_us / scale;
    if max <= 0.0 {
        return vec![0.0, scale];
    }
    let exp = max.log10().floor();
    let mut chosen = 10f64.powf(exp);
    'outer: for offset in [-1.0, 0.0, 1.0] {
        let base = 10f64.powf(exp + offset);
        for multiple in [1.0, 2.0, 5.0] {
            let step = multiple * base;
            if (max / step).ceil() <= 6.0 {
                chosen = step;
                break 'outer;
            }
        }
    }
    let count = (max / chosen).ceil().max(1.0) as usize;
    (0..=count).map(|i| i as f64 * chosen * scale).collect()
}

pub(super) fn resolve_timings(
    spec: &RawMap,
    facts: &ReportFacts,
    panels: &mut Vec<ReportPanel>,
    snippets: &mut dyn SnippetSource,
) -> Result<ReportTimings, ReportFileError> {
    let unit = non_null(spec, "unit")
        .and_then(Raw::as_str)
        .and_then(TimingUnit::from_name)
        .unwrap_or(TimingUnit::Us);
    let scale = unit_us(unit);
    required_list(spec, "spec", "tracks", "map")?;
    let tracks = maps(spec.get("tracks"), "spec.tracks")?;
    let base = resolve_side(spec, &tracks, unit, FlowSide::Base, facts, panels, snippets);
    let head = resolve_side(spec, &tracks, unit, FlowSide::Head, facts, panels, snippets);
    let measured_max = base
        .tracks
        .iter()
        .chain(&head.tracks)
        .flat_map(|t| {
            t.bars
                .iter()
                .map(|b| b.start_us + b.dur_us)
                .chain(t.instants.iter().map(|i| i.at_us))
        })
        .fold(0.0, f64::max);
    let ticks_us = match truthy(spec, "ticks").and_then(Raw::as_list) {
        Some(ticks) => ticks
            .items
            .iter()
            .filter_map(Raw::as_num)
            .map(|v| v * scale)
            .collect(),
        None => nice_ticks_us(measured_max, unit),
    };
    Ok(ReportTimings {
        title: non_null(spec, "title")
            .map_or_else(|| "Measured timings".into(), |v| js_string(Some(v))),
        caption: truthy_text(spec, "caption"),
        axis_label: non_null(spec, "axisLabel").map_or_else(
            || format!("Time ({})", unit_label(unit)),
            |v| js_string(Some(v)),
        ),
        unit,
        axis_max_us: ticks_us.last().copied().unwrap_or(scale).max(measured_max),
        ticks_us,
        base,
        head,
    })
}

fn resolve_side(
    spec: &RawMap,
    tracks: &[&RawMap],
    unit: TimingUnit,
    side: FlowSide,
    facts: &ReportFacts,
    panels: &mut Vec<ReportPanel>,
    snippets: &mut dyn SnippetSource,
) -> ReportTimingSide {
    let data = facts.data;
    let side_spec = spec.get(side.as_str()).and_then(Raw::as_map);
    let result = data.spans.as_ref().and_then(|s| match side {
        FlowSide::Base => s.base.as_ref(),
        FlowSide::Head => s.head.as_ref(),
    });
    let spans = result.and_then(|r| r.facts.as_ref());
    let authored = |key: &str| {
        side_spec
            .and_then(|s| non_null(s, key))
            .map(|v| js_string(Some(v)))
    };
    let label = authored("label").unwrap_or_else(|| {
        match side {
            FlowSide::Base => "Before",
            FlowSide::Head => "After",
        }
        .into()
    });
    let source_path = result
        .and_then(|r| source_path_of(r, spans.and_then(|f| f.source_path.as_deref())))
        .or_else(|| spans.and_then(|f| f.source_path.clone()))
        .or_else(|| authored("source"))
        .filter(|p| !p.is_empty());
    // an authored `0` or `false` hides the command and names no run
    let run = side_spec
        .and_then(|s| non_null(s, "run"))
        .map_or_else(
            || spans.and_then(|f| f.command.clone()),
            |v| v.truthy().then(|| js_string(Some(v))),
        )
        .filter(|r| !r.is_empty());
    let revision_status = result.map_or(InputRevisionStatus::MissingInput, |r| {
        revision_status_of(&r.checks.revision)
    });
    let revision_detail =
        revision_detail_of(result.map(|r| &r.checks.revision), "no trace-spans input");
    let missing_reason = match result {
        None => Some("no trace-spans input for this side".to_string()),
        Some(r) if r.facts.is_none() => Some(
            r.status_lines
                .iter()
                .find(|l| l.starts_with("Missing input:"))
                .or_else(|| r.checks.missing_inputs.first().map(|m| &m.impact))
                .cloned()
                .unwrap_or_else(|| "trace-spans input unavailable".into()),
        ),
        Some(_) => None,
    };
    let origin = spans.and_then(|f| f.min_ts_us).unwrap_or(0.0);
    let mut info = ReportTimingPanelInfo {
        side,
        kind: TimingPanelKind::Track,
        track_id: None,
        track_label: label.clone(),
        span_name: None,
        status: TimingStatus::NotMeasured,
        start_us: None,
        dur_us: None,
        raw_ts_us: None,
        unit,
        source_path: source_path.clone(),
        run: run.clone(),
        revision_status,
        revision_detail: Some(revision_detail.clone()),
        resolution_us: None,
        missing_reason: missing_reason.clone(),
        file: None,
        line: None,
    };
    let (out, side_resolution) =
        tracks::materialize_tracks(tracks, spans, origin, &info, facts, panels, snippets);
    info.kind = TimingPanelKind::Side;
    info.status = if spans.is_some() {
        TimingStatus::Measured
    } else {
        TimingStatus::NotMeasured
    };
    info.resolution_us = side_resolution;
    info.missing_reason = missing_reason.filter(|r| !r.is_empty());
    finish_side(info, out, panels)
}

fn finish_side(
    info: ReportTimingPanelInfo,
    tracks: Vec<ReportTimingTrack>,
    panels: &mut Vec<ReportPanel>,
) -> ReportTimingSide {
    let side_panel = format!("timing-{}", info.side.as_str());
    let title = match &info.run {
        Some(run) => format!("{} · {run}", info.track_label),
        None => info.track_label.clone(),
    };
    let mut new = panel(side_panel.clone(), PanelKind::Timing, title);
    new.timing = Some(info.clone());
    panels.push(new);
    ReportTimingSide {
        side: info.side,
        label: info.track_label,
        run: info.run,
        source_path: info.source_path,
        revision_status: info.revision_status,
        revision_detail: info.revision_detail,
        missing_reason: info.missing_reason,
        resolution_us: info.resolution_us,
        panel_id: side_panel,
        tracks,
    }
}
