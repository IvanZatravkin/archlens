//! Mirrors `readLocalLinksConnectors` and `readLocalFlowsFile` of `src/connectors/host.ts`: files
//! the reviewer supplies from outside the capture.

use archlens_core::connectors::checks::{CaptureContext, DEFAULT_MAX_INPUT_BYTES};
use archlens_core::connectors::flows::{FLOWS_MAX_INPUT_BYTES, parse_authored_flows};
use archlens_core::connectors::model::ConnectorResult;
use archlens_core::diagram::model::LinksSource;
use archlens_core::model::AuthoredFlowsDocument;
use archlens_core::util::slash;
use archlens_inputs::authored_diagrams::{
    AuthoredDiagramInputFacts, AuthoredDiagramRawInput, parse_authored_diagram,
};

use crate::connectors_host::{read_file_capped, resolve_from_cwd};

// @topic external-input-connectors
#[derive(Debug)]
pub struct LocalLinks {
    pub links: Vec<LinksSource>,
    pub results: Vec<ConnectorResult<AuthoredDiagramInputFacts>>,
}

// @topic external-input-connectors
/// A flows file the review goes on without, and reports.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LocalFlowsError {
    pub path: String,
    pub error: String,
}

// @topic external-input-connectors
/// Fails on the first links file that cannot be read or accepted.
pub fn read_local_links_connectors(
    file_paths: &[String],
    context: Option<&CaptureContext>,
) -> Result<LocalLinks, String> {
    let cap = context
        .and_then(|c| c.max_file_bytes)
        .unwrap_or(DEFAULT_MAX_INPUT_BYTES);
    let mut out = LocalLinks {
        links: Vec::new(),
        results: Vec::new(),
    };
    for file in file_paths {
        let unreadable = |detail: String| format!("Could not read links file {file}: {detail}");
        let path = resolve_from_cwd(file).map_err(|error| unreadable(error.to_string()))?;
        let read =
            read_file_capped(&path, cap, None).map_err(|failure| unreadable(failure.detail))?;
        let result = parse_authored_diagram(
            AuthoredDiagramRawInput {
                path: Some(slash(file)),
                raw: read.buffer,
                origin: Some("local".to_string()),
                revision: None,
            },
            context,
        );
        match &result.facts {
            Some(facts) if result.checks.schema == "accepted" => {
                out.links.push(facts.links_source.clone());
            }
            _ => {
                let detail = result
                    .checks
                    .inputs
                    .first()
                    .and_then(|input| input.detail.clone())
                    .unwrap_or_else(|| result.status_lines.join(" "));
                return Err(format!("Invalid links file {file}: {detail}"));
            }
        }
        out.results.push(result);
    }
    Ok(out)
}

// @topic external-input-connectors
pub fn read_local_flows_file(file_path: &str) -> Result<AuthoredFlowsDocument, LocalFlowsError> {
    let source_path = slash(file_path);
    let refused = |error: String| LocalFlowsError {
        path: source_path.clone(),
        error,
    };
    let path = resolve_from_cwd(file_path).map_err(|error| refused(error.to_string()))?;
    let read = read_file_capped(&path, FLOWS_MAX_INPUT_BYTES, None)
        .map_err(|failure| refused(failure.detail))?;
    parse_authored_flows(&read.buffer, Some(&source_path)).map_err(refused)
}

#[cfg(test)]
mod tests {
    //! Messages are what `readLocalFlowsFile` and `readLocalLinksConnectors` of
    //! `dist/connectors/host.js` gave for the same files.
    use super::*;

    #[test]
    fn local_files_are_read_or_refused_as_typescript_does() {
        let dir = tempfile::tempdir().unwrap();
        let at = |name: &str| format!("{}/{name}", dir.path().display());
        std::fs::write(at("bad.flows.yaml"), "flows: {}").unwrap();
        std::fs::write(at("bad.links.yaml"), "- 1\n").unwrap();
        std::fs::write(at("ok.links.yaml"), "diagram: a.mmd\nboxes: {}\n").unwrap();

        let missing = at("none.yaml");
        let refused = |path: &str, error: String| {
            Err(LocalFlowsError {
                path: path.to_string(),
                error,
            })
        };
        let not_found = format!("ENOENT: no such file or directory, stat '{missing}'");
        assert_eq!(
            read_local_flows_file(&missing),
            refused(&missing, not_found.clone())
        );
        let bad = at("bad.flows.yaml");
        assert_eq!(
            read_local_flows_file(&bad),
            refused(&bad, "flows.flows must be an array".to_string())
        );

        let links = |file: &str, cap: Option<u64>| {
            let context = CaptureContext {
                max_file_bytes: cap,
                ..CaptureContext::default()
            };
            read_local_links_connectors(&[file.to_string()], Some(&context))
        };
        assert_eq!(
            links(&missing, None).unwrap_err(),
            format!("Could not read links file {missing}: {not_found}")
        );
        let bad = at("bad.links.yaml");
        assert_eq!(
            links(&bad, None).unwrap_err(),
            format!("Invalid links file {bad}: A links file must be a YAML mapping")
        );
        assert_eq!(
            links(&bad, Some(1)).unwrap_err(),
            format!("Could not read links file {bad}: {bad} (4 bytes) exceeds 1 byte cap")
        );
        let ok = at("ok.links.yaml");
        let accepted = links(&ok, None).unwrap();
        assert_eq!(accepted.results.len(), 1);
        assert_eq!(
            accepted.links,
            [LinksSource {
                path: ok,
                text: "diagram: a.mmd\nboxes: {}\n".to_string(),
                origin: "local".to_string(),
            }]
        );
    }
}
