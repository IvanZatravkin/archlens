use std::collections::HashMap;

use archlens_core::connectors::model::{ConnectorResult, TraceSpansFacts};
use archlens_types::EngineEntity;

use crate::last_line;

pub(super) fn path(value: &str) -> Option<String> {
    let slashed = value.replace('\\', "/");
    let normalized = slashed.strip_prefix("./").unwrap_or(&slashed);
    (!normalized.is_empty()).then(|| normalized.to_owned())
}

pub(super) fn function_at<'a>(
    functions: &HashMap<String, Vec<&'a EngineEntity>>,
    file: &str,
    line: u32,
) -> Result<&'a EngineEntity, &'static str> {
    let candidates = functions
        .get(file)
        .into_iter()
        .flatten()
        .filter(|entity| {
            last_line(&entity.location)
                .is_some_and(|last| entity.location.line <= line && line <= last)
        })
        .copied()
        .collect::<Vec<_>>();
    match candidates.as_slice() {
        [entity] => Ok(*entity),
        [] => Err("no function contains this line"),
        _ => Err("multiple functions contain this line"),
    }
}

pub(super) fn content_path_is_unverified(
    input: &ConnectorResult<TraceSpansFacts>,
    file: &str,
) -> bool {
    let content = &input.checks.content;
    content.mismatched_files.as_ref().is_some_and(|files| {
        files
            .iter()
            .any(|candidate| path(candidate).as_deref() == Some(file))
    }) || content.missing_from_capture.as_ref().is_some_and(|files| {
        files
            .iter()
            .any(|candidate| path(candidate).as_deref() == Some(file))
    })
}
