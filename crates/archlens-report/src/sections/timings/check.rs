//! The authored `timings` section. It names tracks only: every width comes from measured spans.

use archlens_core::js;

use crate::checker::Checker;
use crate::checker::keys::{Kind, lookup, prop};
use archlens_report_model::doc::Raw;
use archlens_report_model::js_raw::js_string;
use archlens_report_model::records::FlowSide;

const FORBIDDEN_TIMING_KEYS: [&str; 14] = [
    "width", "w", "start", "ts", "end", "duration", "dur", "spans", "bars", "x", "y", "value",
    "pct", "percent",
];

fn forbidden(key: &str) -> Option<String> {
    FORBIDDEN_TIMING_KEYS.contains(&key).then(|| format!(
                    "key \"{key}\" is forbidden in timings: widths, start times, and durations are never authored; they come from measured spans"
))
}

pub(in crate::sections) const KEYS: Option<Kind> = Some(Kind::Section {
    captions: &["title", "caption", "axisLabel"],
    fields: &["unit", "ticks", "base", "head", "tracks"],
    forbidden: Some(forbidden),
});
const SIDE: Kind = Kind::Section {
    captions: &["label", "run"],
    fields: &["source"],
    forbidden: Some(forbidden),
};
const TRACK: Kind = Kind::Section {
    captions: &["label"],
    fields: &["id", "lane", "pid", "tid", "thread_name"],
    forbidden: Some(forbidden),
};

const TIMING_UNITS: [&str; 3] = ["us", "ms", "s"];

fn nonempty(value: &Raw) -> Option<&str> {
    value.as_str().filter(|s| !js::js_trim(s).is_empty())
}

fn is_track_id(value: &Raw) -> bool {
    value.as_num().is_some_and(f64::is_finite) || nonempty(value).is_some()
}

fn tick_problem(ticks: &Raw) -> Option<&'static str> {
    let short = "ticks must be an array of at least 2 numbers starting at 0";
    let Some(ticks) = ticks.as_list().filter(|l| l.items.len() >= 2) else {
        return Some(short);
    };
    let numbers: Option<Vec<f64>> = ticks
        .items
        .iter()
        .map(|v| v.as_num().filter(|n| n.is_finite() && *n >= 0.0))
        .collect();
    match numbers {
        None => Some("ticks must contain finite non-negative numbers"),
        Some(n) if n[0] != 0.0 => Some("ticks must start at 0"),
        Some(n) if n.windows(2).any(|w| w[1] <= w[0]) => Some("ticks must be strictly increasing"),
        Some(_) => None,
    }
}

impl Checker<'_> {
    pub(super) fn check_timings(&mut self, timings: &Raw) {
        if timings.as_map().is_none() {
            self.failed("timings", "timings must be a mapping");
            return;
        }
        if let Some(unit) = prop(timings, "unit")
            && !unit.as_str().is_some_and(|u| TIMING_UNITS.contains(&u))
        {
            let message = format!("unit must be one of {}", TIMING_UNITS.join(", "));
            self.failed("timings", message);
        }
        if let Some(problem) = prop(timings, "ticks").and_then(tick_problem) {
            self.failed("timings", problem);
        }
        for side in [FlowSide::Base, FlowSide::Head] {
            self.check_timing_side(timings, side);
        }
        let tracks = prop(timings, "tracks")
            .and_then(Raw::as_list)
            .filter(|l| !l.items.is_empty());
        let Some(tracks) = tracks else {
            self.failed("timings", "tracks must be a nonempty list");
            return;
        };
        let mut ids: Vec<&str> = Vec::new();
        let mut ok = true;
        for (index, track) in tracks.items.iter().enumerate() {
            let id = prop(track, "id").and_then(nonempty);
            let label = id.map_or_else(|| index.to_string(), str::to_string);
            let what = format!("timings.tracks[{label}]");
            if track.as_map().is_none() {
                self.failed(&what, "track must be a mapping");
                ok = false;
                continue;
            }
            for message in self.track_problems(track, &what, &mut ids) {
                self.failed(&what, message);
                ok = false;
            }
        }
        if ok && !self.has_failure(|what| what.starts_with("timings")) {
            let count = tracks.items.len();
            let plural = if count == 1 { "" } else { "s" };
            self.passed("timings", format!("{count} timing track{plural} declared"));
        }
    }

    fn check_timing_side(&mut self, timings: &Raw, side: FlowSide) {
        let Some(spec) = prop(timings, side.as_str()) else {
            return;
        };
        let what = format!("timings.{}", side.as_str());
        if spec.as_map().is_none() {
            self.failed(&what, format!("{what} must be a mapping"));
            return;
        }
        self.keys(SIDE, Some(spec), &what);
        self.captions_of(SIDE, Some(spec), Some(side.as_str()), &what);
        let Some(source) = prop(spec, "source") else {
            return;
        };
        let Some(source) = nonempty(source) else {
            self.failed(&what, "source must be a nonempty string");
            return;
        };
        let spans = self.facts.data.spans.as_ref().and_then(|s| match side {
            FlowSide::Base => s.base.as_ref(),
            FlowSide::Head => s.head.as_ref(),
        });
        let actual = spans.and_then(|result| {
            let input = result.checks.inputs.first().and_then(|i| i.path.as_deref());
            input.or_else(|| result.facts.as_ref().and_then(|f| f.source_path.as_deref()))
        });
        if let Some(actual) = actual.filter(|a| !a.is_empty() && *a != source) {
            let message =
                format!("source \"{source}\" does not match bundle spans path \"{actual}\"");
            self.failed(&what, message);
        }
    }

    fn track_problems<'t>(
        &mut self,
        track: &'t Raw,
        what: &str,
        ids: &mut Vec<&'t str>,
    ) -> Vec<String> {
        self.keys(TRACK, Some(track), what);
        self.captions_of(TRACK, Some(track), Some("head"), what);
        let mut out = Vec::new();
        match prop(track, "id").and_then(nonempty) {
            None => out.push("track id must be a nonempty string".into()),
            Some(id) if ids.contains(&id) => out.push(format!("duplicate track id \"{id}\"")),
            Some(id) => ids.push(id),
        }
        if let Some(lane) = prop(track, "lane")
            && !(lane.as_str().is_some() && lookup(&self.lanes, Some(lane)).is_some())
        {
            out.push(format!(
                "lane \"{}\" is not declared",
                js_string(Some(lane))
            ));
        }
        let thread = prop(track, "thread_name");
        let pid = prop(track, "pid");
        let tid = prop(track, "tid");
        if thread.is_some_and(|t| nonempty(t).is_none()) {
            out.push("thread_name must be a nonempty string".into());
        }
        if pid.is_some_and(|v| !is_track_id(v)) {
            out.push("pid must be a finite number or nonempty string".into());
        }
        if tid.is_some_and(|v| !is_track_id(v)) {
            out.push("tid must be a finite number or nonempty string".into());
        }
        if tid.is_some() && pid.is_none() && thread.is_none() {
            out.push("tid requires pid or thread_name".into());
        }
        if thread.is_none() && pid.is_none() {
            out.push("track needs thread_name or pid/tid mapping".into());
        }
        out
    }
}
