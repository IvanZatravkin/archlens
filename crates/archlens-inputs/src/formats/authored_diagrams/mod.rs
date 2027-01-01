//! Mirrors `src/connectors/authored-diagrams.ts`: one links file, read into claims and checked
//! against the captured paths.
//! @feature authored-module-diagrams

pub use archlens_core::diagram::links;

use indexmap::IndexSet;
use serde::{Deserialize, Serialize};

use crate::formats::checks::{
    CaptureContext, ContentCheckParams, FailedConnectorParams, build_connector_result,
    build_content_check, captured_path_set, check_revision, make_failed_connector_result,
    not_available_content_check,
};
use crate::formats::load::parse_single_file;
use crate::formats::model::{ConnectorChecks, ConnectorResult, ContentCheck, InputCheckEntry};
use archlens_core::diagram::links::{LinksFile, LinksSource, read_links};
use archlens_core::util::slash;

use crate::formats::Entries;
use crate::input::Input;

pub mod api {
    pub use super::{
        AUTHORED_DIAGRAM_KINDS, AuthoredDiagramInputFacts, AuthoredDiagramRawInput, links,
        parse_authored_diagram,
    };
}

pub(super) type Facts = AuthoredDiagramInputFacts;
pub(super) const KINDS: &[&str] = &AUTHORED_DIAGRAM_KINDS;
pub(super) const ENTRIES: Entries = Entries::Repeated;

pub(super) fn parse(input: Input<'_>) -> Result<ConnectorResult<Facts>, String> {
    let data = input.data;
    Ok(parse_authored_diagram(
        AuthoredDiagramRawInput {
            path: data.source_path,
            raw: data.raw,
            origin: Some("local".to_string()),
            revision: data.revision,
        },
        input.context,
    ))
}

// @topic mermaid-diagram-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthoredDiagramInputFacts {
    pub schema_version: u32,
    pub links_source: LinksSource,
    pub parsed: LinksFile,
}

// @topic mermaid-diagram-checking
#[derive(Clone, Debug, Default)]
pub struct AuthoredDiagramRawInput {
    pub path: Option<String>,
    pub raw: Vec<u8>,
    /// `capture` or `local`; `local` when left out.
    pub origin: Option<String>,
    pub revision: Option<String>,
}

pub const AUTHORED_DIAGRAM_KINDS: [&str; 2] = ["authored-diagrams", "links-yaml"];

const ID: &str = "authored-diagrams";

const FATAL_LINK_PROBLEMS: [&str; 3] = [
    "Not valid YAML:",
    "Not read:",
    "A links file must be a YAML mapping",
];

fn is_glob_pattern(path: &str) -> bool {
    path.contains(['*', '?', '[', ']', '{', '}', '!'])
}

fn check_diagram_content(parsed: &LinksFile, context: Option<&CaptureContext>) -> ContentCheck {
    let known = captured_path_set(context);
    if known.is_empty() {
        return not_available_content_check(None);
    }
    let claimed = parsed.boxes.iter().flat_map(|claim| &claim.files);
    let targets: IndexSet<String> = parsed
        .diagram
        .iter()
        .chain(claimed)
        .filter(|path| !is_glob_pattern(path))
        .map(|path| {
            let path = slash(path);
            path.strip_prefix("./").unwrap_or(&path).to_string()
        })
        .collect();
    if targets.is_empty() {
        return not_available_content_check(None);
    }
    let mapped_files = targets.len() as u64;
    let missing: Vec<String> = targets
        .into_iter()
        .filter(|target| !known.contains(target))
        .collect();
    build_content_check(ContentCheckParams {
        kind: "path-and-line-bounds".to_string(),
        matched_files: mapped_files - missing.len() as u64,
        mapped_files,
        mismatched_files: None,
        missing_from_capture: Some(missing),
        detail: None,
    })
}

// @topic mermaid-diagram-checking
pub fn parse_authored_diagram(
    input: AuthoredDiagramRawInput,
    context: Option<&CaptureContext>,
) -> ConnectorResult<AuthoredDiagramInputFacts> {
    let source_path = match input.path.as_deref() {
        Some(path) if !path.is_empty() => slash(path),
        _ => "diagram.links.yaml".to_string(),
    };
    let failed = |schema: &str, detail: String, bytes: u64| {
        make_failed_connector_result(FailedConnectorParams {
            connector_id: ID.to_string(),
            kind: ID.to_string(),
            path: Some(source_path.clone()),
            suite: None,
            presence: "present".to_string(),
            schema: schema.to_string(),
            reason: schema.to_string(),
            impact: "Linked diagram checks omit this links file.".to_string(),
            detail: Some(detail),
            bytes: Some(bytes),
            expected_revision: context.and_then(|c| c.head_revision.clone()),
            actual_revision: input.revision.clone(),
            expected_side: context.and_then(|c| c.revision_side.clone()),
        })
    };
    let (bytes, (text, parsed)) = match parse_single_file(
        &input.raw,
        context,
        |bytes, cap| format!("Links file ({bytes} bytes) exceeds {cap} byte cap."),
        |text| {
            let text = text.to_string();
            let parsed = read_links(&text);
            let fatal = parsed.problems.iter().find(|problem| {
                FATAL_LINK_PROBLEMS
                    .iter()
                    .any(|prefix| problem.starts_with(prefix))
            });
            if let Some(fatal) = fatal {
                return Err(fatal.clone());
            }
            Ok((text, parsed))
        },
        failed,
    ) {
        Ok(parsed) => parsed,
        Err(failed) => return failed,
    };

    let checks = ConnectorChecks {
        revision: check_revision(
            context.and_then(|c| c.head_revision.as_deref()),
            input.revision.as_deref(),
            context.and_then(|c| c.revision_side.as_deref()),
        ),
        content: check_diagram_content(&parsed, context),
        presence: "present".to_string(),
        schema: "accepted".to_string(),
        inputs: vec![InputCheckEntry {
            kind: ID.to_string(),
            path: Some(source_path.clone()),
            suite: None,
            presence: "present".to_string(),
            schema: Some("accepted".to_string()),
            bytes: Some(bytes),
            detail: None,
        }],
        missing_inputs: Vec::new(),
    };
    let facts = AuthoredDiagramInputFacts {
        schema_version: 1,
        links_source: LinksSource {
            path: source_path,
            text,
            origin: input.origin.unwrap_or_else(|| "local".to_string()),
        },
        parsed,
    };
    build_connector_result(ID, Some(facts), checks)
}
