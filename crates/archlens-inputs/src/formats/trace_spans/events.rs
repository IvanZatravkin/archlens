use serde_json::{Map, Value};

use archlens_core::js::js_trim;
use archlens_core::validate::{
    as_object, assert_boolean, assert_finite_number, assert_non_empty_string, assert_one_of,
    assert_optional_string, safe_integer,
};

use archlens_core::connectors::model::TraceTrackId;

#[derive(Default)]
pub(super) struct ParsedEventArgs {
    pub(super) unmeasured: Option<bool>,
    pub(super) resolution_us: Option<f64>,
    pub(super) file: Option<String>,
    pub(super) line: Option<u32>,
    pub(super) track_name: Option<String>,
    pub(super) raw_args: Option<Map<String, Value>>,
}

pub(super) enum DecodedEvent {
    Metadata {
        pid: TraceTrackId,
        tid: TraceTrackId,
        name: String,
        args: ParsedEventArgs,
    },
    Timed(TimedEvent),
}

pub(super) struct EndEvent {
    pub(super) name: Option<String>,
    pub(super) cat: Option<String>,
    pub(super) pid: TraceTrackId,
    pub(super) tid: TraceTrackId,
    pub(super) ts: f64,
    pub(super) args: ParsedEventArgs,
}

pub(super) enum TimedEvent {
    Complete {
        name: String,
        cat: Option<String>,
        pid: TraceTrackId,
        tid: TraceTrackId,
        ts: f64,
        dur: f64,
        args: ParsedEventArgs,
    },
    Begin {
        name: String,
        cat: Option<String>,
        pid: TraceTrackId,
        tid: TraceTrackId,
        ts: f64,
        args: ParsedEventArgs,
    },
    End(EndEvent),
    Instant {
        name: String,
        cat: Option<String>,
        pid: TraceTrackId,
        tid: TraceTrackId,
        ts: f64,
        scope: String,
        args: ParsedEventArgs,
    },
}

pub(super) fn decode_event(raw_event: &Value, index: usize) -> Result<DecodedEvent, String> {
    let where_ = format!("traceEvents[{index}]");
    let ev = as_object(Some(raw_event), &where_)?;
    let at = |key: &str| format!("{where_}.{key}");
    let ph = assert_one_of(ev.get("ph"), &["M", "X", "B", "E", "i"], &at("ph"))?;
    let pid = validate_track_id(ev.get("pid"), &at("pid"))?;
    let tid = if ph == "M" && !ev.contains_key("tid") {
        TraceTrackId::Number(0.0)
    } else {
        validate_track_id(ev.get("tid"), &at("tid"))?
    };
    let name = if ph == "E" {
        assert_optional_string(ev.get("name"), &at("name"))?.map(str::to_string)
    } else {
        Some(assert_non_empty_string(ev.get("name"), &at("name"))?.to_string())
    };
    let cat = ev
        .get("cat")
        .map(|v| {
            v.as_str()
                .filter(|s| !s.contains('\0'))
                .map(str::to_string)
                .ok_or_else(|| format!("{where_}.cat must be a string"))
        })
        .transpose()?;
    let args = validate_event_args(ev.get("args"), &at("args"))?;

    if ph == "M" {
        if let Some(ts) = ev.get("ts") {
            assert_time(Some(ts), &at("ts"))?;
        }
        if ev.contains_key("dur") {
            return Err(format!("{where_}.dur is only valid on ph='X' events"));
        }
        return Ok(DecodedEvent::Metadata {
            pid,
            tid,
            name: name.unwrap_or_default(),
            args,
        });
    }

    let ts = assert_time(ev.get("ts"), &at("ts"))?;
    if ph == "X" {
        let dur = assert_time(ev.get("dur"), &at("dur"))?;
        return Ok(DecodedEvent::Timed(TimedEvent::Complete {
            name: name.unwrap_or_default(),
            cat,
            pid,
            tid,
            ts,
            dur,
            args,
        }));
    }
    if ev.contains_key("dur") {
        return Err(format!("{where_}.dur is only valid on ph='X' events"));
    }

    match ph {
        "B" => Ok(DecodedEvent::Timed(TimedEvent::Begin {
            name: name.unwrap_or_default(),
            cat,
            pid,
            tid,
            ts,
            args,
        })),
        "E" => Ok(DecodedEvent::Timed(TimedEvent::End(EndEvent {
            name,
            cat,
            pid,
            tid,
            ts,
            args,
        }))),
        _ => {
            let scope = match ev.get("s") {
                None => "t",
                Some(s) => assert_one_of(Some(s), &["g", "p", "t"], &at("s"))?,
            };
            Ok(DecodedEvent::Timed(TimedEvent::Instant {
                name: name.unwrap_or_default(),
                cat,
                pid,
                tid,
                ts,
                scope: scope.to_string(),
                args,
            }))
        }
    }
}

fn assert_time(value: Option<&Value>, where_: &str) -> Result<f64, String> {
    assert_finite_number(value, where_, 0.0, f64::INFINITY)
}

fn validate_track_id(value: Option<&Value>, where_: &str) -> Result<TraceTrackId, String> {
    match value {
        Some(Value::Number(n)) => n.as_f64().map(TraceTrackId::Number),
        Some(Value::String(s)) if !js_trim(s).is_empty() && !s.contains('\0') => {
            Some(TraceTrackId::Name(s.clone()))
        }
        _ => None,
    }
    .ok_or_else(|| format!("{where_} must be a finite number or nonempty string"))
}

fn validate_event_args(raw: Option<&Value>, where_: &str) -> Result<ParsedEventArgs, String> {
    let Some(raw) = raw else {
        return Ok(ParsedEventArgs::default());
    };
    let obj = as_object(Some(raw), where_)?;
    let at = |key: &str| format!("{where_}.{key}");
    let mut out = ParsedEventArgs {
        raw_args: Some(obj.clone()),
        ..ParsedEventArgs::default()
    };
    out.unmeasured = obj
        .get("unmeasured")
        .map(|v| assert_boolean(Some(v), &at("unmeasured")))
        .transpose()?;
    if let Some(value) = obj.get("resolutionUs") {
        let resolution = assert_finite_number(
            Some(value),
            &at("resolutionUs"),
            f64::NEG_INFINITY,
            f64::INFINITY,
        )?;
        if resolution <= 0.0 {
            return Err(format!("{where_}.resolutionUs must be > 0"));
        }
        out.resolution_us = Some(resolution);
    }
    if let Some(value) = obj.get("file") {
        out.file = Some(assert_non_empty_string(Some(value), &at("file"))?.to_string());
    }
    if let Some(value) = obj.get("line") {
        let line = safe_integer(Some(value))
            .filter(|&n| n >= 1.0)
            .ok_or_else(|| format!("{where_}.line must be a positive integer"))?;
        // A line beyond `u32` saturates, and stays beyond the end of any captured file.
        out.line = Some(line as u32);
    }
    if let Some(value) = obj.get("name") {
        out.track_name = Some(assert_non_empty_string(Some(value), &at("name"))?.to_string());
    }
    Ok(out)
}
