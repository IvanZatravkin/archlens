use crate::geometry::{Point, Rect, TextClass};
use crate::records::{FlowSide, InputRevisionStatus, TimingUnit, string_union};
use archlens_core::js::{number_to_string, serialize_numbers, to_fixed};
use serde::{Deserialize, Serialize};

pub type Timings = ReportTimings;

// @topic svg-diagram-drawing
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TextAnchor {
    Start,
    Middle,
    End,
}

// @topic svg-diagram-drawing
#[derive(Clone, Debug)]
pub struct TimeTextRun {
    pub text: String,
    pub cls: TextClass,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub anchor: Option<TextAnchor>,
    pub caution_prefix: Option<bool>,
    pub muted: Option<bool>,
}

// @topic svg-diagram-drawing
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TimeBarKind {
    HeatLow,
    HeatMid,
    HeatHigh,
    Unmeasured,
    Missing,
}

// @topic svg-diagram-drawing
#[derive(Clone, Debug)]
pub struct TimeBarGeometry {
    pub bar: Option<ReportTimingBar>,
    pub track_id: String,
    pub side: FlowSide,
    pub kind: TimeBarKind,
    pub rect: Rect,
    pub panel_id: String,
    pub lines: Vec<TimeTextRun>,
    pub leader: Option<[Point; 2]>,
    pub aria_label: String,
}

// @topic svg-diagram-drawing
#[derive(Clone, Debug)]
pub struct TimeInstantGeometry {
    pub instant: ReportTimingInstant,
    pub line_x: f64,
    pub point: Point,
    pub line_top: f64,
    pub line_bottom: f64,
    pub text: TimeTextRun,
    pub panel_id: String,
    pub aria_label: String,
}

// @topic svg-diagram-drawing
#[derive(Clone, Debug)]
pub struct TimeTrackGeometry {
    pub track: ReportTimingTrack,
    pub side: FlowSide,
    pub frame: Rect,
    pub label_lines: Vec<TimeTextRun>,
    pub bars: Vec<TimeBarGeometry>,
    pub instants: Vec<TimeInstantGeometry>,
}

// @topic svg-diagram-drawing
#[derive(Clone, Debug)]
pub struct TimeGroupGeometry {
    pub side: ReportTimingSide,
    pub frame: Rect,
    pub header: Rect,
    pub header_lines: Vec<TimeTextRun>,
    pub tracks: Vec<TimeTrackGeometry>,
}

// @topic svg-diagram-drawing
#[derive(Clone, Debug)]
pub struct TimeTickGeometry {
    pub us: f64,
    pub x: f64,
    pub grid_top: f64,
    pub grid_bottom: f64,
    pub label: Option<TimeTextRun>,
}

// @topic svg-diagram-drawing
#[derive(Clone, Debug)]
pub struct TimePictureGeometry {
    pub timings: ReportTimings,
    pub width: f64,
    pub height: f64,
    pub plot_x: f64,
    pub plot_width: f64,
    pub plot_top: f64,
    pub plot_bottom: f64,
    pub groups: Vec<TimeGroupGeometry>,
    pub ticks: Vec<TimeTickGeometry>,
    pub axis_label: Vec<TimeTextRun>,
}

fn trim_decimals(n: f64, max_dec: u32) -> String {
    let fixed = to_fixed(n, max_dec);
    if !fixed.contains('.') {
        return fixed;
    }
    let digits = fixed.trim_end_matches('0');
    digits.strip_suffix('.').unwrap_or(digits).to_string()
}

/// Formats a microsecond duration in the chart's unit, always with a value and a unit.
pub fn format_duration(us: f64, unit: TimingUnit) -> String {
    let (divisor, suffix) = match unit {
        TimingUnit::Us => (1.0, "µs"),
        TimingUnit::Ms => (1_000.0, "ms"),
        TimingUnit::S => (1_000_000.0, "s"),
    };
    let val = us / divisor;
    if val == 0.0 {
        return format!("0 {suffix}");
    }
    if unit == TimingUnit::Us && val.is_finite() && val.fract() == 0.0 {
        return format!("{} {suffix}", number_to_string(val));
    }
    let dec = if val >= 100.0 {
        1
    } else if val >= 1.0 {
        2
    } else {
        3
    };
    format!("{} {suffix}", trim_decimals(val, dec))
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportTimingBar {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cat: Option<String>,
    #[serde(serialize_with = "serialize_numbers")]
    pub start_us: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub dur_us: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub raw_ts_us: f64,
    pub unmeasured: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(serialize_with = "serialize_numbers")]
    pub resolution_us: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(serialize_with = "serialize_numbers")]
    pub line: Option<f64>,
    pub panel_id: String,
}

string_union!(InstantScope { Global = "g", Process = "p", Thread = "t" });

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportTimingInstant {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cat: Option<String>,
    #[serde(serialize_with = "serialize_numbers")]
    pub at_us: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub raw_ts_us: f64,
    pub scope: InstantScope,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(serialize_with = "serialize_numbers")]
    pub resolution_us: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(serialize_with = "serialize_numbers")]
    pub line: Option<f64>,
    pub panel_id: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportTimingTrack {
    pub id: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lane: Option<String>,
    pub missing: bool,
    pub bars: Vec<ReportTimingBar>,
    pub instants: Vec<ReportTimingInstant>,
    pub panel_id: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportTimingSide {
    pub side: FlowSide,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_path: Option<String>,
    pub revision_status: InputRevisionStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision_detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub missing_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(serialize_with = "serialize_numbers")]
    pub resolution_us: Option<f64>,
    pub panel_id: String,
    pub tracks: Vec<ReportTimingTrack>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportTimings {
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub caption: Option<String>,
    pub axis_label: String,
    pub unit: TimingUnit,
    /// Shared axis maximum in microseconds.
    #[serde(serialize_with = "serialize_numbers")]
    pub axis_max_us: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub ticks_us: Vec<f64>,
    pub base: ReportTimingSide,
    pub head: ReportTimingSide,
}

pub(in crate::sections) use crate::sections::empty_art as attach_art;
