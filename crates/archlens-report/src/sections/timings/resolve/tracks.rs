use crate::facts::ReportFacts;
use crate::resolution::{SnippetSource, non_null, panel, truthy_text};
use archlens_core::connectors::model::{
    TraceInstantFact, TraceSpanFact, TraceSpansFacts, TraceTrackId,
};
use archlens_core::js;
use archlens_report_model::doc::{Raw, RawMap};
use archlens_report_model::js_raw::js_string;
use archlens_report_model::records::{
    CodeSnippet, ExploreItem, FlowSide, PanelKind, ReportPanel, ReportTimingPanelInfo,
    ResolvedAnchor, TimingPanelKind, TimingStatus,
};
use archlens_report_model::sections::{
    InstantScope, ReportTimingBar, ReportTimingInstant, ReportTimingTrack,
};
use std::cmp::Ordering;
use std::collections::HashSet;

type SelectedTrack<'a> = (Vec<&'a TraceSpanFact>, Vec<&'a TraceInstantFact>);

fn track_key(pid: &TraceTrackId, tid: &TraceTrackId) -> String {
    let part = |id: &TraceTrackId| match id {
        TraceTrackId::Number(n) => format!("number:{}", js::number_to_string(*n)),
        TraceTrackId::Name(s) => format!("string:{s}"),
    };
    format!("{}\0{}", part(pid), part(tid))
}

/// `id === authored`.
fn is_id(id: &TraceTrackId, authored: &Raw) -> bool {
    match (id, authored) {
        (TraceTrackId::Number(a), Raw::Num(b)) => a == b,
        (TraceTrackId::Name(a), Raw::Str(b)) => a == b,
        _ => false,
    }
}

/// The `(pid, tid)` pairs a track selects.
fn track_matcher<'a>(
    track: &'a RawMap,
    facts: &TraceSpansFacts,
) -> impl Fn(&TraceTrackId, &TraceTrackId) -> bool + use<'a> {
    let pid = track.get("pid");
    let tid = track.get("tid");
    let tid_matches = move |id: &TraceTrackId| tid.is_none_or(|t| is_id(id, t));
    let named: Option<HashSet<String>> = track.get("thread_name").map(|name| {
        facts
            .threads
            .iter()
            .filter(|th| {
                th.name.is_some()
                    && th.name.as_deref() == name.as_str()
                    && pid.is_none_or(|p| is_id(&th.pid, p))
                    && tid_matches(&th.tid)
            })
            .map(|th| track_key(&th.pid, &th.tid))
            .collect()
    });
    move |item_pid, item_tid| match &named {
        Some(keys) => keys.contains(&track_key(item_pid, item_tid)),
        None => pid.is_some_and(|p| is_id(item_pid, p)) && tid_matches(item_tid),
    }
}

fn selected_track<'a>(track: &RawMap, facts: &'a TraceSpansFacts) -> SelectedTrack<'a> {
    let matches = track_matcher(track, facts);
    let mut bars: Vec<_> = facts
        .spans
        .iter()
        .filter(|s| matches(&s.pid, &s.tid))
        .collect();
    bars.sort_by(|a, b| {
        a.ts.partial_cmp(&b.ts)
            .unwrap_or(Ordering::Equal)
            .then_with(|| b.dur.partial_cmp(&a.dur).unwrap_or(Ordering::Equal))
    });
    let mut instants: Vec<_> = facts
        .instants
        .iter()
        .filter(|i| matches(&i.pid, &i.tid))
        .collect();
    instants.sort_by(|a, b| a.ts.partial_cmp(&b.ts).unwrap_or(Ordering::Equal));
    (bars, instants)
}

pub(super) fn materialize_tracks(
    tracks: &[&RawMap],
    spans: Option<&TraceSpansFacts>,
    origin: f64,
    info: &ReportTimingPanelInfo,
    facts: &ReportFacts,
    panels: &mut Vec<ReportPanel>,
    snippets: &mut dyn SnippetSource,
) -> (Vec<ReportTimingTrack>, Option<f64>) {
    let mut out = Vec::new();
    let mut side_resolution: Option<f64> = None;
    for track in tracks {
        let selected = spans.map(|facts| selected_track(track, facts));
        let (resolved, resolution) =
            resolve_track(track, selected, origin, info, facts, panels, snippets);
        if let Some(resolution) = resolution {
            side_resolution = Some(side_resolution.map_or(resolution, |max| max.max(resolution)));
        }
        out.push(resolved);
    }
    (out, side_resolution)
}

fn resolve_track(
    track: &RawMap,
    selected: Option<SelectedTrack<'_>>,
    origin: f64,
    info: &ReportTimingPanelInfo,
    facts: &ReportFacts,
    panels: &mut Vec<ReportPanel>,
    snippets: &mut dyn SnippetSource,
) -> (ReportTimingTrack, Option<f64>) {
    let id = js_string(track.get("id"));
    let track_label = non_null(track, "label").map_or_else(|| id.clone(), |v| js_string(Some(v)));
    let track_panel = format!("timing-{}-{id}", info.side.as_str());
    let lane = truthy_text(track, "lane");
    let title = format!("{} · {track_label}", info.track_label);
    let selected = match selected {
        Some((bars, instants)) if !bars.is_empty() || !instants.is_empty() => (bars, instants),
        selected => {
            let mut panel_info = info.clone();
            panel_info.kind = TimingPanelKind::Track;
            panel_info.status = TimingStatus::NotMeasured;
            panel_info.track_id = Some(id.clone());
            panel_info.track_label = track_label.clone();
            panel_info.missing_reason = match selected {
                Some(_) => Some(format!("no spans recorded for track \"{track_label}\"")),
                None => info.missing_reason.clone(),
            };
            panels.push(timing_panel(track_panel.clone(), title, panel_info));
            return (
                ReportTimingTrack {
                    id,
                    label: track_label,
                    lane,
                    missing: true,
                    bars: Vec::new(),
                    instants: Vec::new(),
                    panel_id: track_panel,
                },
                None,
            );
        }
    };
    materialize_track(track, selected, origin, info, facts, panels, snippets)
}

fn materialize_track(
    track: &RawMap,
    (raw_bars, raw_instants): SelectedTrack<'_>,
    origin: f64,
    info: &ReportTimingPanelInfo,
    facts: &ReportFacts,
    panels: &mut Vec<ReportPanel>,
    snippets: &mut dyn SnippetSource,
) -> (ReportTimingTrack, Option<f64>) {
    let id = js_string(track.get("id"));
    let track_label = non_null(track, "label").map_or_else(|| id.clone(), |v| js_string(Some(v)));
    let track_panel = format!("timing-{}-{id}", info.side.as_str());
    let lane = truthy_text(track, "lane");
    let mut panel_info = info.clone();
    panel_info.track_id = Some(id.clone());
    panel_info.missing_reason = None;
    let mut resolved_track = ReportTimingTrack {
        id,
        label: track_label,
        lane,
        missing: false,
        bars: Vec::new(),
        instants: Vec::new(),
        panel_id: track_panel,
    };
    let (bars, mut side_resolution) = materialize_bars(
        raw_bars,
        origin,
        &panel_info,
        &resolved_track,
        facts,
        panels,
        snippets,
    );
    let (instants, instant_resolution) = materialize_instants(
        raw_instants,
        origin,
        &panel_info,
        &resolved_track,
        facts,
        panels,
        snippets,
    );
    bump_resolution(&mut side_resolution, instant_resolution);
    resolved_track.bars = bars;
    resolved_track.instants = instants;
    (resolved_track, side_resolution)
}

fn materialize_bars(
    raw_bars: Vec<&TraceSpanFact>,
    origin: f64,
    info: &ReportTimingPanelInfo,
    track: &ReportTimingTrack,
    facts: &ReportFacts,
    panels: &mut Vec<ReportPanel>,
    snippets: &mut dyn SnippetSource,
) -> (Vec<ReportTimingBar>, Option<f64>) {
    let title = format!("{} · {}", info.track_label, track.label);
    let mut side_resolution: Option<f64> = None;
    let mut bars = Vec::new();
    for (n, s) in raw_bars.into_iter().enumerate() {
        bump_resolution(&mut side_resolution, s.resolution_us);
        let panel_id = format!("timing-{}-{}-b{n}", info.side.as_str(), track.id);
        let start = (s.ts - origin).max(0.0);
        let (code, explore) = location(facts, snippets, info.side, s.file.as_deref(), s.line);
        let status = if s.unmeasured == Some(true) {
            TimingStatus::Unmeasured
        } else {
            TimingStatus::Measured
        };
        let mut item_info = info.clone();
        item_info.kind = TimingPanelKind::Span;
        item_info.track_label = track.label.clone();
        item_info.span_name = Some(s.name.clone());
        item_info.status = status;
        item_info.start_us = Some(start);
        item_info.dur_us = Some(s.dur);
        item_info.raw_ts_us = Some(s.ts);
        item_info.resolution_us = s.resolution_us;
        item_info.file = s.file.clone().filter(|f| !f.is_empty());
        item_info.line = s.line.map(f64::from);
        item_info.missing_reason = None;
        let mut new = timing_panel(panel_id.clone(), format!("{title} — {}", s.name), item_info);
        new.code = code;
        new.explore = explore;
        panels.push(new);
        bars.push(ReportTimingBar {
            id: format!("{}-{}-b{n}", info.side.as_str(), track.id),
            name: s.name.clone(),
            cat: s.cat.clone(),
            start_us: start,
            dur_us: s.dur,
            raw_ts_us: s.ts,
            unmeasured: s.unmeasured == Some(true),
            resolution_us: s.resolution_us,
            file: s.file.clone(),
            line: s.line.map(f64::from),
            panel_id,
        });
    }
    (bars, side_resolution)
}

fn materialize_instants(
    raw_instants: Vec<&TraceInstantFact>,
    origin: f64,
    info: &ReportTimingPanelInfo,
    track: &ReportTimingTrack,
    facts: &ReportFacts,
    panels: &mut Vec<ReportPanel>,
    snippets: &mut dyn SnippetSource,
) -> (Vec<ReportTimingInstant>, Option<f64>) {
    let title = format!("{} · {}", info.track_label, track.label);
    let mut side_resolution: Option<f64> = None;
    let mut instants = Vec::new();
    for (n, i) in raw_instants.into_iter().enumerate() {
        bump_resolution(&mut side_resolution, i.resolution_us);
        let panel_id = format!("timing-{}-{}-i{n}", info.side.as_str(), track.id);
        let at = (i.ts - origin).max(0.0);
        let (code, explore) = location(facts, snippets, info.side, i.file.as_deref(), i.line);
        let mut item_info = info.clone();
        item_info.kind = TimingPanelKind::Instant;
        item_info.track_label = track.label.clone();
        item_info.span_name = Some(i.name.clone());
        item_info.status = TimingStatus::Instant;
        item_info.start_us = Some(at);
        item_info.raw_ts_us = Some(i.ts);
        item_info.resolution_us = i.resolution_us;
        item_info.file = i.file.clone().filter(|f| !f.is_empty());
        item_info.line = i.line.map(f64::from);
        item_info.missing_reason = None;
        let mut new = timing_panel(panel_id.clone(), format!("{title} — {}", i.name), item_info);
        new.code = code;
        new.explore = explore;
        panels.push(new);
        instants.push(ReportTimingInstant {
            id: format!("{}-{}-i{n}", info.side.as_str(), track.id),
            name: i.name.clone(),
            cat: i.cat.clone(),
            at_us: at,
            raw_ts_us: i.ts,
            scope: InstantScope::from_name(&i.scope).unwrap_or(InstantScope::Thread),
            resolution_us: i.resolution_us,
            file: i.file.clone(),
            line: i.line.map(f64::from),
            panel_id,
        });
    }
    (instants, side_resolution)
}

fn bump_resolution(side_resolution: &mut Option<f64>, resolution: Option<f64>) {
    if let Some(resolution) = resolution {
        *side_resolution = Some(side_resolution.map_or(resolution, |max| max.max(resolution)));
    }
}

fn timing_panel(id: String, title: String, info: ReportTimingPanelInfo) -> ReportPanel {
    let mut new = panel(id, PanelKind::Timing, title);
    new.timing = Some(info);
    new
}

/// The code a span or instant names, when its file is captured.
fn location(
    facts: &ReportFacts,
    snippets: &mut dyn SnippetSource,
    side: FlowSide,
    file: Option<&str>,
    line: Option<u32>,
) -> (Vec<CodeSnippet>, Vec<ExploreItem>) {
    let Some(file) = file.filter(|f| !f.is_empty()) else {
        return Default::default();
    };
    let normalised = file.strip_prefix("./").unwrap_or(file);
    let found = [file, normalised]
        .into_iter()
        .find_map(|f| Some((f, facts.lines(side, f)?)));
    let Some((file, lines)) = found else {
        return Default::default();
    };
    let line = (lines.len() as u32).min(line.unwrap_or(1).max(1));
    let code = vec![snippets.snippet(side, file, line, line, None, None)];
    let explore = snippets.explore(&[ResolvedAnchor {
        side,
        file: file.to_string(),
        line,
        end_line: line,
        symbol: None,
        quote: None,
    }]);
    (code, explore)
}
