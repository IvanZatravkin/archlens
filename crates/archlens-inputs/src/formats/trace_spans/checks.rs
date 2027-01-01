use indexmap::IndexMap;
use serde_json::{Map, Value};

use archlens_core::js::number_to_string;
use archlens_core::validate::{as_object, assert_one_of, assert_optional_string};

use super::events::{DecodedEvent, EndEvent, ParsedEventArgs, TimedEvent, decode_event};
use archlens_core::connectors::checks::{
    CaptureContext, ContentCheckParams, build_content_check, captured_line_count_for,
    captured_path_set, normalize_slash, not_available_content_check,
};
use archlens_core::connectors::model::{
    ContentCheck, TraceInstantFact, TraceSpanFact, TraceSpansFacts, TraceTrackId,
    TraceTrackProcess, TraceTrackThread,
};

struct OpenBeginEvent {
    name: String,
    cat: Option<String>,
    pid: TraceTrackId,
    tid: TraceTrackId,
    ts: f64,
    args: ParsedEventArgs,
}

#[derive(Default)]
struct DocumentState {
    processes: IndexMap<String, TraceTrackProcess>,
    threads: IndexMap<String, TraceTrackThread>,
    open_stacks: IndexMap<String, Vec<OpenBeginEvent>>,
    spans: Vec<TraceSpanFact>,
    instants: Vec<TraceInstantFact>,
}

struct DocumentHeader<'a> {
    events: &'a [Value],
    display_time_unit: Option<&'a str>,
    meta_revision: Option<&'a str>,
    command: Option<&'a str>,
}

// @topic schema-validation
pub fn validate_trace_events_document(
    parsed: &Value,
    source_path: Option<&str>,
    manifest_revision: Option<&str>,
) -> Result<TraceSpansFacts, String> {
    let header = document_header(parsed)?;
    let mut state = DocumentState::default();
    for (index, raw_event) in header.events.iter().enumerate() {
        let event = decode_event(raw_event, index)?;
        apply_event(event, &mut state, index)?;
    }
    finish_document(state, header, source_path, manifest_revision)
}

fn document_header(parsed: &Value) -> Result<DocumentHeader<'_>, String> {
    let root = as_object(Some(parsed), "traceEvents")?;
    let Some(events) = root.get("traceEvents").and_then(Value::as_array) else {
        return Err("traceEvents.traceEvents must be an array".to_string());
    };
    let display_time_unit = root
        .get("displayTimeUnit")
        .map(|v| assert_one_of(Some(v), &["ms", "ns"], "traceEvents.displayTimeUnit"))
        .transpose()?;
    let metadata = root
        .get("metadata")
        .map(|v| as_object(Some(v), "traceEvents.metadata"))
        .transpose()?;
    let meta_revision = assert_optional_string(
        metadata.and_then(|m| m.get("revision")),
        "traceEvents.metadata.revision",
    )?;
    let command = assert_optional_string(
        metadata.and_then(|m| m.get("command")),
        "traceEvents.metadata.command",
    )?;
    Ok(DocumentHeader {
        events,
        display_time_unit,
        meta_revision,
        command,
    })
}

fn apply_event(event: DecodedEvent, state: &mut DocumentState, index: usize) -> Result<(), String> {
    match event {
        DecodedEvent::Metadata {
            pid,
            tid,
            name,
            args,
        } => apply_metadata_event(pid, tid, name, args, state, index),
        DecodedEvent::Timed(event) => apply_timed_event(event, state, index),
    }
}

fn apply_metadata_event(
    pid: TraceTrackId,
    tid: TraceTrackId,
    name: String,
    args: ParsedEventArgs,
    state: &mut DocumentState,
    index: usize,
) -> Result<(), String> {
    match name.as_str() {
        track @ ("process_name" | "thread_name") => {
            let Some(label) = args.track_name.as_deref() else {
                return Err(format!(
                    "traceEvents[{index}].args.name must be a nonempty string for {track}"
                ));
            };
            if track == "process_name" {
                ensure_process(&mut state.processes, &pid, Some(label));
            } else {
                ensure_process(&mut state.processes, &pid, None);
                ensure_thread(&mut state.threads, &pid, &tid, Some(label));
            }
        }
        _ => ensure_process(&mut state.processes, &pid, None),
    }
    Ok(())
}

fn apply_timed_event(
    event: TimedEvent,
    state: &mut DocumentState,
    index: usize,
) -> Result<(), String> {
    let (pid, tid) = event_track(&event);
    ensure_process(&mut state.processes, pid, None);
    ensure_thread(&mut state.threads, pid, tid, None);
    match event {
        TimedEvent::Complete {
            name,
            cat,
            pid,
            tid,
            ts,
            dur,
            args,
        } => state.spans.push(TraceSpanFact {
            name,
            cat,
            pid,
            tid,
            ts,
            dur,
            unmeasured: args.unmeasured,
            resolution_us: args.resolution_us,
            file: args.file,
            line: args.line,
            args: args.raw_args,
        }),
        TimedEvent::Begin {
            name,
            cat,
            pid,
            tid,
            ts,
            args,
        } => state
            .open_stacks
            .entry(track_key(&pid, &tid))
            .or_default()
            .push(OpenBeginEvent {
                name,
                cat,
                pid,
                tid,
                ts,
                args,
            }),
        TimedEvent::End(event) => close_span(event, state, index)?,
        TimedEvent::Instant {
            name,
            cat,
            pid,
            tid,
            ts,
            scope,
            args,
        } => state.instants.push(TraceInstantFact {
            name,
            cat,
            pid,
            tid,
            ts,
            scope,
            unmeasured: args.unmeasured,
            resolution_us: args.resolution_us,
            file: args.file,
            line: args.line,
            args: args.raw_args,
        }),
    }
    Ok(())
}

fn close_span(event: EndEvent, state: &mut DocumentState, index: usize) -> Result<(), String> {
    let EndEvent {
        name,
        cat,
        pid,
        tid,
        ts,
        args,
    } = event;
    let key = track_key(&pid, &tid);
    let open = state
        .open_stacks
        .get_mut(&key)
        .and_then(Vec::pop)
        .ok_or_else(|| {
            format!(
                "traceEvents[{index}]: unmatched 'E' event for pid={}, tid={}",
                id_text(&pid),
                id_text(&tid)
            )
        })?;
    if let Some(name) = name.as_deref().filter(|&name| name != open.name) {
        return Err(format!(
            "traceEvents[{index}]: 'E' event name \"{name}\" does not match open 'B' \"{}\"",
            open.name
        ));
    }
    if ts < open.ts {
        return Err(format!(
            "traceEvents[{index}]: 'E' timestamp {} precedes 'B' timestamp {}",
            number_to_string(ts),
            number_to_string(open.ts)
        ));
    }
    state.spans.push(TraceSpanFact {
        name: open.name,
        cat: open.cat.or(cat),
        pid,
        tid,
        ts: open.ts,
        dur: ts - open.ts,
        unmeasured: args.unmeasured.or(open.args.unmeasured),
        resolution_us: args.resolution_us.or(open.args.resolution_us),
        file: args.file.or(open.args.file),
        line: args.line.or(open.args.line),
        args: merge_args(open.args.raw_args.as_ref(), args.raw_args.as_ref()),
    });
    Ok(())
}

fn event_track(event: &TimedEvent) -> (&TraceTrackId, &TraceTrackId) {
    match event {
        TimedEvent::Complete { pid, tid, .. }
        | TimedEvent::Begin { pid, tid, .. }
        | TimedEvent::Instant { pid, tid, .. } => (pid, tid),
        TimedEvent::End(event) => (&event.pid, &event.tid),
    }
}

fn finish_document(
    state: DocumentState,
    header: DocumentHeader<'_>,
    source_path: Option<&str>,
    manifest_revision: Option<&str>,
) -> Result<TraceSpansFacts, String> {
    if let Some(first) = state.open_stacks.values().find_map(|stack| stack.first()) {
        return Err(format!(
            "Unclosed 'B' event \"{}\" for pid={}, tid={}",
            first.name,
            id_text(&first.pid),
            id_text(&first.tid)
        ));
    }
    let extents = state
        .spans
        .iter()
        .map(|s| (s.ts, s.ts + s.dur))
        .chain(state.instants.iter().map(|i| (i.ts, i.ts)));
    let range = extents.reduce(|a, b| (a.0.min(b.0), a.1.max(b.1)));
    Ok(TraceSpansFacts {
        schema_version: 1,
        source_path: source_path
            .filter(|path| !path.is_empty())
            .map(str::to_string),
        // The embedded revision wins, so manifest metadata cannot relabel stale evidence.
        revision: header
            .meta_revision
            .or(manifest_revision)
            .filter(|revision| !revision.is_empty())
            .map(str::to_string),
        display_time_unit: header.display_time_unit.map(str::to_string),
        command: header.command.map(str::to_string),
        min_ts_us: range.map(|r| r.0),
        max_ts_us: range.map(|r| r.1),
        processes: state.processes.into_values().collect(),
        threads: state.threads.into_values().collect(),
        spans: state.spans,
        instants: state.instants,
    })
}

fn id_key(id: &TraceTrackId) -> String {
    match id {
        TraceTrackId::Number(n) => format!("number:{}", number_to_string(*n)),
        TraceTrackId::Name(s) => format!("string:{s}"),
    }
}

fn track_key(pid: &TraceTrackId, tid: &TraceTrackId) -> String {
    format!("{}\0{}", id_key(pid), id_key(tid))
}

fn id_text(id: &TraceTrackId) -> String {
    match id {
        TraceTrackId::Number(n) => number_to_string(*n),
        TraceTrackId::Name(s) => s.clone(),
    }
}

fn merge_args(
    begin: Option<&Map<String, Value>>,
    end: Option<&Map<String, Value>>,
) -> Option<Map<String, Value>> {
    if begin.is_none() && end.is_none() {
        return None;
    }
    let mut merged = Map::new();
    for (key, value) in begin.into_iter().chain(end).flatten() {
        merged.insert(key.clone(), value.clone());
    }
    Some(
        archlens_core::js::object_entries(&merged)
            .into_iter()
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect(),
    )
}

fn ensure_process(
    processes: &mut IndexMap<String, TraceTrackProcess>,
    pid: &TraceTrackId,
    name: Option<&str>,
) {
    let entry = processes
        .entry(id_key(pid))
        .or_insert_with(|| TraceTrackProcess {
            pid: pid.clone(),
            name: None,
        });
    entry.pid = pid.clone();
    if let Some(name) = name {
        entry.name = Some(name.to_string());
    }
}

fn ensure_thread(
    threads: &mut IndexMap<String, TraceTrackThread>,
    pid: &TraceTrackId,
    tid: &TraceTrackId,
    name: Option<&str>,
) {
    let entry = threads
        .entry(track_key(pid, tid))
        .or_insert_with(|| TraceTrackThread {
            pid: pid.clone(),
            tid: tid.clone(),
            name: None,
        });
    entry.pid = pid.clone();
    entry.tid = tid.clone();
    if let Some(name) = name {
        entry.name = Some(name.to_string());
    }
}

pub(super) fn check_trace_spans_content(
    facts: &TraceSpansFacts,
    context: Option<&CaptureContext>,
) -> ContentCheck {
    let known = captured_path_set(context);
    if known.is_empty() {
        return not_available_content_check(None);
    }

    // The highest line cited per file; 0 where only the file is cited.
    let mut max_lines: IndexMap<String, u64> = IndexMap::new();
    let cited = facts
        .spans
        .iter()
        .map(|s| (&s.file, s.line))
        .chain(facts.instants.iter().map(|i| (&i.file, i.line)));
    for (file, line) in cited {
        let Some(file) = file else { continue };
        let path = normalize_slash(file);
        let path = path.strip_prefix("./").unwrap_or(&path).to_string();
        let max = max_lines.entry(path).or_insert(0);
        *max = (*max).max(u64::from(line.unwrap_or(0)));
    }
    if max_lines.is_empty() {
        return not_available_content_check(None);
    }

    let mut matched_files = 0;
    let mut mismatched_files = Vec::new();
    let mut missing_from_capture = Vec::new();
    for (path, &max_line) in &max_lines {
        if !known.contains(path) {
            missing_from_capture.push(path.clone());
        } else if captured_line_count_for(path, context).is_some_and(|count| max_line > count) {
            mismatched_files.push(path.clone());
        } else {
            matched_files += 1;
        }
    }
    build_content_check(ContentCheckParams {
        kind: "path-and-line-bounds".to_string(),
        matched_files,
        mapped_files: max_lines.len() as u64,
        mismatched_files: Some(mismatched_files),
        missing_from_capture: Some(missing_from_capture),
        detail: None,
    })
}
