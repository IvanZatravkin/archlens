use std::collections::{HashMap, HashSet};

use archlens_core::connectors::model::{ConnectorResult, TraceSpansFacts};
use archlens_core::js::JsNumbers;
use archlens_types::EngineEntity;
use archlens_types::graph::ProviderOutput;
use indexmap::IndexMap;
use serde_json::json;

use super::{BY_FUNCTION, INSTANT, SPAN, gap};
use crate::file_location;

fn row_location(file: Option<&str>, line: Option<u32>) -> archlens_types::EngineLocation {
    let mut at = file_location(file);
    if file.is_some()
        && let Some(line) = line
    {
        at.line = line;
    }
    at
}

struct FunctionSummary<'a> {
    entity: &'a EngineEntity,
    span_count: u64,
    duration_us: Option<f64>,
    duration_overflow: bool,
}

pub(super) struct Rows<'a> {
    files: HashSet<String>,
    functions: HashMap<String, Vec<&'a EngineEntity>>,
    summaries: IndexMap<String, FunctionSummary<'a>>,
}

impl<'a> Rows<'a> {
    pub(super) fn new(
        files: HashSet<String>,
        functions: HashMap<String, Vec<&'a EngineEntity>>,
    ) -> Self {
        Self {
            files,
            functions,
            summaries: IndexMap::new(),
        }
    }

    pub(super) fn add_input(
        &mut self,
        output: &mut ProviderOutput,
        input: &ConnectorResult<TraceSpansFacts>,
        input_index: usize,
        label: &str,
        facts: &TraceSpansFacts,
    ) {
        output.collected.insert(SPAN.kind.into());
        output.collected.insert(INSTANT.kind.into());
        output.collected.insert(BY_FUNCTION.kind.into());

        self.append_span_rows(output, input, input_index, label, facts);
        self.append_instant_rows(output, input_index, label, facts);
    }

    pub(super) fn finish(self, output: &mut ProviderOutput) {
        for (id, summary) in self.summaries {
            let mut attrs = json!({
                "joinKey": id,
                "spanCount": summary.span_count,
            });
            if let Some(duration_us) = summary.duration_us.filter(|_| !summary.duration_overflow) {
                attrs["durationUs"] = duration_us.to_json();
            }
            output.entities.push(EngineEntity {
                id: format!("trace-spans:function:{id}"),
                kind: "extension".into(),
                subkind: Some(BY_FUNCTION.kind.into()),
                provider: BY_FUNCTION.provider.into(),
                name: summary.entity.name.clone(),
                qualified_name: summary.entity.qualified_name.clone(),
                exported: summary.entity.exported,
                location: summary.entity.location.clone(),
                certainty: summary.entity.certainty.clone(),
                text: None,
                attrs: Some(attrs),
            });
        }
    }

    fn append_span_rows(
        &mut self,
        output: &mut ProviderOutput,
        input: &ConnectorResult<TraceSpansFacts>,
        input_index: usize,
        label: &str,
        facts: &TraceSpansFacts,
    ) {
        for (event_index, span) in facts.spans.iter().enumerate() {
            let id = format!("trace-spans:span:{input_index}:{event_index}");
            let source_file = span.file.as_deref().and_then(super::checks::path);
            let file_key = source_file
                .as_deref()
                .filter(|file| self.files.contains(*file));
            let mapping = match (file_key, span.line) {
                (Some(file), Some(_)) if super::checks::content_path_is_unverified(input, file) => {
                    Err("the source path or line does not match captured content")
                }
                (Some(file), Some(line)) => super::checks::function_at(&self.functions, file, line),
                (Some(_), None) => Err("the trace span has a file but no line"),
                (None, _) => Err("the trace span has no file in the captured head"),
            };

            let mut attrs = json!({
                "eventName": span.name,
                "pid": span.pid,
                "tid": span.tid,
                "tsUs": span.ts.to_json(),
                "traceSource": label,
            });
            if let Some(cat) = &span.cat {
                attrs["cat"] = json!(cat);
            }
            if let Some(file) = &span.file {
                attrs["file"] = json!(file);
            }
            if let Some(line) = span.line {
                attrs["line"] = json!(line);
            }
            if let Some(unmeasured) = span.unmeasured {
                attrs["unmeasured"] = json!(unmeasured);
            }
            if let Some(resolution_us) = span.resolution_us {
                attrs["resolutionUs"] = resolution_us.to_json();
            }
            if let Some(file) = file_key {
                attrs["joinKey"] = json!(file);
            }
            let measured = span.unmeasured != Some(true);
            if measured {
                attrs["durationUs"] = span.dur.to_json();
            }
            output.entities.push(EngineEntity {
                id: id.clone(),
                kind: "extension".into(),
                subkind: Some(SPAN.kind.into()),
                provider: SPAN.provider.into(),
                name: Some(span.name.clone()),
                qualified_name: None,
                exported: None,
                location: row_location(file_key, span.line),
                certainty: "measured".into(),
                text: None,
                attrs: Some(attrs),
            });

            match mapping {
                Ok(entity) => {
                    let summary = self.summaries.entry(entity.id.clone()).or_insert_with(|| {
                        FunctionSummary {
                            entity,
                            span_count: 0,
                            duration_us: None,
                            duration_overflow: false,
                        }
                    });
                    summary.span_count += 1;
                    if measured && !summary.duration_overflow {
                        let total = summary.duration_us.unwrap_or(0.0) + span.dur;
                        if total.is_finite() {
                            summary.duration_us = Some(total);
                        } else {
                            summary.duration_overflow = true;
                            gap(
                                output,
                                &[BY_FUNCTION],
                                None,
                                Some(&entity.id),
                                format!("Measured trace durations overflow for {}.", entity.id),
                            );
                        }
                    } else if !measured {
                        gap(
                            output,
                            &[SPAN, BY_FUNCTION],
                            file_key,
                            Some(&entity.id),
                            format!(
                                "Trace span {id} ({}) is unmeasured; its durationUs is unknown.",
                                span.name
                            ),
                        );
                    }
                }
                Err(reason) => gap(
                    output,
                    &[SPAN, BY_FUNCTION],
                    file_key,
                    None,
                    format!(
                        "Trace span {id} ({}) has no unique function mapping: {reason}.",
                        span.name
                    ),
                ),
            }
        }
    }

    fn append_instant_rows(
        &mut self,
        output: &mut ProviderOutput,
        input_index: usize,
        label: &str,
        facts: &TraceSpansFacts,
    ) {
        for (event_index, instant) in facts.instants.iter().enumerate() {
            let id = format!("trace-spans:instant:{input_index}:{event_index}");
            let source_file = instant.file.as_deref().and_then(super::checks::path);
            let file_key = source_file
                .as_deref()
                .filter(|file| self.files.contains(*file));
            let mut attrs = json!({
                "eventName": instant.name,
                "pid": instant.pid,
                "tid": instant.tid,
                "tsUs": instant.ts.to_json(),
                "scope": instant.scope,
                "traceSource": label,
            });
            if let Some(cat) = &instant.cat {
                attrs["cat"] = json!(cat);
            }
            if let Some(file) = &instant.file {
                attrs["file"] = json!(file);
            }
            if let Some(line) = instant.line {
                attrs["line"] = json!(line);
            }
            if let Some(unmeasured) = instant.unmeasured {
                attrs["unmeasured"] = json!(unmeasured);
            }
            if let Some(resolution_us) = instant.resolution_us {
                attrs["resolutionUs"] = resolution_us.to_json();
            }
            if let Some(file) = file_key {
                attrs["joinKey"] = json!(file);
            } else {
                gap(
                    output,
                    &[INSTANT],
                    None,
                    None,
                    format!(
                        "Trace instant {id} ({}) has no file in the captured head.",
                        instant.name
                    ),
                );
            }
            output.entities.push(EngineEntity {
                id,
                kind: "extension".into(),
                subkind: Some(INSTANT.kind.into()),
                provider: INSTANT.provider.into(),
                name: Some(instant.name.clone()),
                qualified_name: None,
                exported: None,
                location: row_location(file_key, instant.line),
                certainty: "measured".into(),
                text: None,
                attrs: Some(attrs),
            });
        }
    }
}
