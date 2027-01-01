//! First-parent commit and file events, kept separate from per-file history summaries.

use std::collections::HashSet;

use archlens_core::workspace::model::{ChangeEvent, HistoryData, StructuralEvent};
use archlens_engine::graph::limits::listed_files;
use archlens_types::graph::ProviderOutput;
use archlens_types::graph::attach::{Family, JoinKey};
use archlens_types::{EngineEntity, EngineSnapshot};
use serde_json::{Value, json};

use super::{Capture, Source, check_chain, file_location, gap, previous_paths};

const HISTORY_EVENT: Family = Family {
    kind: "history-event",
    provider: "history-events",
    key: JoinKey::File,
    link_roles: &[],
};

const HISTORY_FILE_EVENT: Family = Family {
    kind: "history-file-event",
    provider: "history-events",
    key: JoinKey::File,
    link_roles: &[],
};

pub(super) const SOURCE: Source = Source {
    families: &[HISTORY_EVENT, HISTORY_FILE_EVENT],
    collect,
};

pub(super) const NEEDS: super::Needs = super::Needs {
    history: true,
    changes: false,
    measurements: false,
    code: false,
    on_request: true,
};

fn collect(capture: &Capture<'_>) -> Result<Option<ProviderOutput>, String> {
    let Some((history, prefix)) = capture.inputs.history else {
        return Ok(None);
    };
    history_evidence(history, prefix, capture.head).map(Some)
}

/// Rows retain the ordered event stream and each file observation. History paths are rooted at the
/// checkout; head paths are relative to the captured folder named by `path_prefix`.
fn history_evidence(
    history: &HistoryData,
    path_prefix: &str,
    head: &EngineSnapshot,
) -> Result<ProviderOutput, String> {
    if history.base.as_deref().is_none_or(str::is_empty)
        || history.head.as_deref().is_none_or(str::is_empty)
        || history
            .events
            .iter()
            .any(|e| e.id.as_deref().is_none_or(str::is_empty) || e.id == e.parent)
    {
        return Err("Captured history is not a first-parent chain".into());
    }
    check_chain(history)?;
    let mut output = ProviderOutput {
        provider: HISTORY_EVENT.provider.into(),
        ..ProviderOutput::default()
    };
    let Some(head_revision) = head.revision.as_deref() else {
        gap(
            &mut output,
            SOURCE.families,
            None,
            None,
            "History revision cannot be verified because the captured head has no revision.".into(),
        );
        return Ok(output);
    };
    if history.head.as_deref() != Some(head_revision) {
        gap(
            &mut output,
            SOURCE.families,
            None,
            None,
            "The history ends at another revision than the captured head.".into(),
        );
        return Ok(output);
    }

    output.collected.insert(HISTORY_EVENT.kind.into());
    output.collected.insert(HISTORY_FILE_EVENT.kind.into());
    if history.complete != Some(true) {
        let detail = match history.complete {
            Some(false) => "Captured history is incomplete.",
            None => "Captured history completeness was not recorded.",
            Some(true) => unreachable!(),
        };
        let limitations = history.limitations.as_deref().unwrap_or_default().join(" ");
        let detail = if limitations.is_empty() {
            detail.to_string()
        } else {
            format!("{detail} {limitations}")
        };
        gap(&mut output, SOURCE.families, None, None, detail);
    }
    if history.structural_complete != Some(true) {
        let detail = match history.structural_complete {
            Some(false) => "Structural history is incomplete.",
            None => "Structural history completeness was not recorded.",
            Some(true) => unreachable!(),
        };
        gap(&mut output, &[HISTORY_EVENT], None, None, detail.into());
    }

    let captured_paths: HashSet<_> = listed_files(head).into_iter().collect();
    let file_links = file_links(history, path_prefix, &captured_paths);
    for (sequence, event) in history.events.iter().enumerate() {
        let event_id = event.id.as_deref().expect("validated history event id");
        let mut attrs = event_attrs(event, sequence, event_id);
        if let Some(structural) = &event.structural {
            attrs["structuralCount"] = json!(structural.len());
            attrs["structuralEvents"] =
                json!(structural_events_json(structural, path_prefix, event_id)?);
        } else {
            attrs["structuralState"] = json!("not-recorded");
            if history.structural_complete == Some(true) {
                gap(
                    &mut output,
                    &[HISTORY_EVENT],
                    None,
                    None,
                    format!("Structural history for event {event_id} was not recorded."),
                );
            }
        }
        let label = event.subject.clone().unwrap_or_else(|| event_id.into());
        output.entities.push(EngineEntity {
            id: format!("{}:event:{event_id}", HISTORY_EVENT.provider),
            kind: "extension".into(),
            subkind: Some(HISTORY_EVENT.kind.into()),
            provider: HISTORY_EVENT.provider.into(),
            name: Some(label),
            qualified_name: None,
            exported: None,
            location: file_location(None),
            certainty: "measured".into(),
            text: None,
            attrs: Some(attrs),
        });
        gap(
            &mut output,
            &[HISTORY_EVENT],
            None,
            None,
            format!("History event {event_id} has no single captured file join key."),
        );

        file_event_evidence(
            event,
            event_id,
            sequence,
            path_prefix,
            &file_links,
            &captured_paths,
            &mut output,
        );
    }
    Ok(output)
}

fn file_event_evidence<'a>(
    event: &ChangeEvent,
    event_id: &str,
    sequence: usize,
    path_prefix: &str,
    file_links: &[Vec<Option<&'a str>>],
    captured_paths: &HashSet<&'a str>,
    output: &mut ProviderOutput,
) {
    for (file_index, file) in event.files.iter().enumerate() {
        let join_key = file_links[sequence][file_index];
        let path = file.recorded_path.as_deref().unwrap_or(file.path.as_str());
        let display_path = relative_path(path_prefix, path);
        let mut attrs = json!({
            "eventId": event_id,
            "eventSequence": sequence,
            "path": display_path,
            "status": file.status,
        });
        if let Some(order) = event.order {
            attrs["order"] = json!(order);
        }
        if let Some(subject) = &event.subject {
            attrs["subject"] = json!(subject);
        }
        if let Some(recorded_path) = &file.recorded_path {
            attrs["recordedPath"] = json!(relative_path(path_prefix, recorded_path));
            attrs["currentPath"] = json!(relative_path(path_prefix, &file.path));
        }
        if let Some(previous_path) = &file.previous_path {
            attrs["previousPath"] = json!(relative_path(path_prefix, previous_path));
        }
        let added_known = add_line_count(&mut attrs, "addedLines", &file.added);
        let removed_known = add_line_count(&mut attrs, "removedLines", &file.removed);
        if let Some(join_key) = join_key {
            attrs["joinKey"] = json!(join_key);
        }

        output.entities.push(EngineEntity {
            id: format!(
                "{}:file:{event_id}:{file_index}",
                HISTORY_FILE_EVENT.provider
            ),
            kind: "extension".into(),
            subkind: Some(HISTORY_FILE_EVENT.kind.into()),
            provider: HISTORY_FILE_EVENT.provider.into(),
            name: Some(display_path.clone()),
            qualified_name: None,
            exported: None,
            location: file_location(Some(join_key.unwrap_or(&display_path))),
            certainty: "measured".into(),
            text: None,
            attrs: Some(attrs),
        });

        if join_key.is_none() {
            let candidate = relative_path(path_prefix, &file.path);
            let path_scope = captured_paths
                .contains(candidate.as_str())
                .then_some(candidate.as_str());
            gap(
                output,
                &[HISTORY_FILE_EVENT],
                path_scope,
                None,
                format!(
                    "History file event {event_id} for {display_path} has no verified head-file link."
                ),
            );
        }
        if !added_known || !removed_known {
            let mut unknown = Vec::new();
            if !added_known {
                unknown.push("addedLines");
            }
            if !removed_known {
                unknown.push("removedLines");
            }
            gap(
                output,
                &[HISTORY_FILE_EVENT],
                join_key,
                None,
                format!(
                    "History file event {event_id} for {display_path} has no measured {}.",
                    unknown.join(" and ")
                ),
            );
        }
    }
}

fn event_attrs(event: &ChangeEvent, sequence: usize, event_id: &str) -> Value {
    let mut attrs = json!({
        "eventId": event_id,
        "eventSequence": sequence,
        "fileCount": event.files.len(),
    });
    if let Some(parent) = &event.parent {
        attrs["parentId"] = json!(parent);
    }
    if let Some(order) = event.order {
        attrs["order"] = json!(order);
    }
    if let Some(subject) = &event.subject {
        attrs["subject"] = json!(subject);
    }
    if let Some(committed_at) = &event.committed_at {
        attrs["committedAt"] = json!(committed_at);
    }
    if let Some(broad) = event.broad {
        attrs["broad"] = json!(broad);
    }
    attrs
}

fn structural_events_json(
    structural: &[StructuralEvent],
    path_prefix: &str,
    event_id: &str,
) -> Result<String, String> {
    let mut records = serde_json::to_value(structural).map_err(|error| {
        format!("Could not serialize structural history for {event_id}: {error}")
    })?;
    if let Some(records) = records.as_array_mut() {
        for record in records {
            for endpoint in ["source", "target"] {
                if let Some(endpoint) = record.get_mut(endpoint) {
                    rebase_file(endpoint, "file", path_prefix);
                }
            }
            if let Some(evidence) = record.get_mut("evidence") {
                for side in ["before", "after"] {
                    if let Some(sites) = evidence.get_mut(side).and_then(Value::as_array_mut) {
                        for site in sites {
                            rebase_file(site, "file", path_prefix);
                        }
                    }
                }
            }
        }
    }
    serde_json::to_string(&records)
        .map_err(|error| format!("Could not serialize structural history for {event_id}: {error}"))
}

fn rebase_file(value: &mut Value, field: &str, path_prefix: &str) {
    if let Some(path) = value.get(field).and_then(Value::as_str).map(str::to_owned) {
        value[field] = json!(relative_path(path_prefix, &path));
    }
}

fn add_line_count(attrs: &mut Value, name: &str, count: &Option<Option<u64>>) -> bool {
    match count {
        Some(Some(lines)) => attrs[name] = json!(lines),
        Some(None) => {
            let state = format!("{name}State");
            attrs[state.as_str()] = json!("unavailable");
        }
        None => {
            let state = format!("{name}State");
            attrs[state.as_str()] = json!("not-recorded");
        }
    }
    matches!(count, Some(Some(_)))
}

fn file_links<'a>(
    history: &HistoryData,
    path_prefix: &str,
    paths: &HashSet<&'a str>,
) -> Vec<Vec<Option<&'a str>>> {
    let mut live = paths
        .iter()
        .map(|path| (format!("{path_prefix}{path}"), *path))
        .collect();
    let mut links: Vec<_> = history
        .events
        .iter()
        .rev()
        .map(|event| previous_paths(&mut live, &event.files))
        .collect();
    links.reverse();
    links
}

fn relative_path(path_prefix: &str, path: &str) -> String {
    if path_prefix.is_empty() {
        path.into()
    } else {
        path.strip_prefix(path_prefix).unwrap_or(path).into()
    }
}

#[cfg(test)]
mod tests;
