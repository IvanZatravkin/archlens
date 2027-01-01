//! Port of `src/cli/inputs.ts`.

use std::io::Read;
use std::path::{Path, PathBuf};

use archlens_core::config::{UserConfig, parse_data_only_config, validate_config_value};
use archlens_core::connectors::checks::{CaptureContext, assert_registered_connectors_accepted};
use archlens_core::connectors::model::{ConnectorResult, CoverageInput};
use archlens_core::connectors::runtime::RuntimeInputFacts;
use archlens_core::diagram::model::LinksSource;
use archlens_core::js::{path_dirname, path_resolve};
use archlens_core::model::ReviewViewsData;
use archlens_core::review_bundle::{MeasuredInputs, attach_measured_inputs};
use archlens_core::workspace::folders::FolderResolver;
use archlens_evidence::ChangedFile;
use archlens_inputs::join::{
    BaseRuntimeSource, LoadedRuntimeInputs, RuntimeAttachInputs, attach_runtime,
    build_report_capture_context,
};
use archlens_store::git::is_ancestor;
use archlens_store::manifest::{
    LoadedInputsBundle, accepted_history_warnings, check_manifest_inputs_inside_folder,
    load_inputs_from_manifest,
};
use archlens_types::Snapshot;

use crate::fs_message;

// @topic schema-validation
/// The `--config` file as data, or the defaults without one.
pub fn read_config_file(file: Option<&str>) -> Result<UserConfig, String> {
    match file {
        Some(file) => {
            let mut bytes = Vec::new();
            std::fs::File::open(file)
                .map_err(|error| fs_message(&error, "open", file))?
                .read_to_end(&mut bytes)
                .map_err(|error| fs_message(&error, "read", file))?;
            parse_data_only_config(&String::from_utf8_lossy(&bytes), Some(file))
        }
        None => validate_config_value(&serde_json::json!({})),
    }
    .map_err(|error| error.to_string())
}

// @topic git-revision-capture
/// What an input read for one side of the comparison is checked against. The captured texts are
/// copied only for a run that has an input to check against them.
pub fn capture_context(
    snapshot: &Snapshot,
    side: Option<&str>,
    allow_revision_mismatch: bool,
    with_texts: bool,
) -> CaptureContext {
    CaptureContext {
        head_revision: snapshot.revision.clone().filter(|r| !r.is_empty()),
        revision_side: side.map(str::to_string),
        captured_files: with_texts.then(|| {
            snapshot
                .files
                .iter()
                .map(|(path, text)| (path.clone(), text.clone()))
                .collect()
        }),
        captured_paths: with_texts.then(|| snapshot.inventory.clone()).flatten(),
        allow_revision_mismatch,
        ..CaptureContext::default()
    }
}

// @topic external-input-connectors
#[derive(Clone, Copy)]
pub struct LoadBundleInputsOptions<'a> {
    pub inputs_path: Option<&'a str>,
    pub inputs_base_path: Option<&'a str>,
    pub head_context: &'a CaptureContext,
    /// Pictures defer base validation until the runtime join asks for it.
    pub base_context: Option<&'a CaptureContext>,
    pub allow_revision_mismatch: bool,
    pub allow_external_inputs: bool,
    pub require_inputs_for_base: bool,
    pub repo_path: Option<&'a Path>,
    pub base_revision: Option<&'a str>,
    pub head_revision: Option<&'a str>,
}

// @topic external-input-connectors
/// The runtime join checks the base against the assembled review and can retry
/// against the head when the caller permits revision mismatches.
#[derive(Clone, Debug)]
pub struct CliRuntimeInputs {
    pub(crate) head: ConnectorResult<RuntimeInputFacts>,
    head_manifest_dir: String,
    base_manifest_path: Option<String>,
    deferred_base: bool,
    allow_revision_mismatch: bool,
    repo_path: Option<PathBuf>,
    base_revision: Option<String>,
    head_revision: Option<String>,
}

// @topic external-input-connectors
#[derive(Clone, Debug, Default)]
pub struct LoadedCliBundleInputs {
    pub links: Vec<LinksSource>,
    pub runtime: Option<CliRuntimeInputs>,
    pub measured: MeasuredInputs,
    base_runtime: Option<ConnectorResult<RuntimeInputFacts>>,
    base_coverage: Option<ConnectorResult<CoverageInput>>,
}

// @topic external-input-connectors
/// Inputs that the display bundle does not retain.
#[derive(Default)]
pub struct RawInputs {
    pub changed: Option<Vec<ChangedFile>>,
    pub head_runtime: Option<ConnectorResult<RuntimeInputFacts>>,
    pub base_runtime: Option<ConnectorResult<RuntimeInputFacts>>,
    pub base_coverage: Option<ConnectorResult<CoverageInput>>,
}

impl LoadedCliBundleInputs {
    pub fn into_raw(self) -> RawInputs {
        RawInputs {
            changed: None,
            head_runtime: self.runtime.map(|r| r.head),
            base_runtime: self.base_runtime,
            base_coverage: self.base_coverage,
        }
    }

    pub fn attach(mut self, data: &mut ReviewViewsData) -> Result<RawInputs, String> {
        if let Some(runtime) = &self.runtime {
            runtime.attach(data, &FolderResolver::new(&*data))?;
        }
        attach_measured_inputs(data, std::mem::take(&mut self.measured));
        Ok(self.into_raw())
    }
}

fn manifest_dir(manifest_path: &str) -> Result<String, String> {
    let cwd = std::env::current_dir().map_err(|error| error.to_string())?;
    Ok(path_dirname(&path_resolve(
        &cwd.to_string_lossy(),
        &[manifest_path],
    )))
}

impl CliRuntimeInputs {
    /// Joins the runtime input against the report. The error is the message the command stops with.
    pub fn attach(
        &self,
        data: &mut ReviewViewsData,
        folders: &FolderResolver,
    ) -> Result<(), String> {
        let base_path = self.base_manifest_path.as_deref().unwrap_or_default();
        let read = |context: &CaptureContext| {
            let loaded = load_inputs_from_manifest(base_path, Some(context))?;
            if self.deferred_base && context.revision_side.as_deref() == Some("base") {
                assert_registered_connectors_accepted(&loaded.results)?;
                warn_history(&loaded);
            }
            Ok(LoadedRuntimeInputs {
                results: loaded.results,
                runtime: loaded.runtime,
            })
        };
        let base = self
            .base_manifest_path
            .as_ref()
            .map(|path| {
                Ok::<_, String>(BaseRuntimeSource {
                    manifest_path: path.clone(),
                    manifest_dir: manifest_dir(path)?,
                    read: &read,
                })
            })
            .transpose()?;
        let check = |base_profile: Option<&str>, head_profile: Option<&str>| {
            let repo = self.repo_path.as_deref()?;
            let base = base_profile.or(self.base_revision.as_deref())?;
            let head = head_profile.or(self.head_revision.as_deref())?;
            if base.is_empty() || head.is_empty() {
                return None;
            }
            let answer = match is_ancestor(repo, base, head) {
                Some(true) => "ancestor",
                Some(false) => "not-ancestor",
                None => "unchecked",
            };
            Some(answer.to_string())
        };
        let inputs = RuntimeAttachInputs {
            head: self.head.clone(),
            head_manifest_dir: Some(self.head_manifest_dir.clone()),
            base,
            allow_revision_mismatch: self.allow_revision_mismatch,
            check_ancestry: self.repo_path.is_some().then_some(&check),
        };
        attach_runtime(data, &inputs, folders)
    }
}

fn load_and_check(
    manifest_path: &str,
    context: &CaptureContext,
) -> Result<LoadedInputsBundle, String> {
    let loaded = load_inputs_from_manifest(manifest_path, Some(context))?;
    assert_registered_connectors_accepted(&loaded.results)?;
    Ok(loaded)
}

fn warn_history(loaded: &LoadedInputsBundle) {
    for warning in accepted_history_warnings(loaded) {
        crate::print_error_line(&warning);
    }
}

// @topic external-input-connectors
pub fn check_external_inputs(
    allow: bool,
    inputs_path: Option<&str>,
    inputs_base_path: Option<&str>,
) -> Result<(), String> {
    if allow {
        return Ok(());
    }
    for path in [inputs_path, inputs_base_path].into_iter().flatten() {
        if !path.is_empty() {
            check_manifest_inputs_inside_folder(path)?;
        }
    }
    Ok(())
}

// @topic external-input-connectors
/// Loads the `--inputs` (head) and `--inputs-base` (base) manifests. The error is the message the
/// command stops with.
pub fn load_cli_bundle_inputs(
    options: LoadBundleInputsOptions<'_>,
) -> Result<LoadedCliBundleInputs, String> {
    let inputs_path = options.inputs_path.filter(|p| !p.is_empty());
    let base_path = options.inputs_base_path.filter(|p| !p.is_empty());
    if options.require_inputs_for_base && base_path.is_some() && inputs_path.is_none() {
        return Err("--inputs-base requires --inputs.".to_string());
    }
    check_external_inputs(options.allow_external_inputs, inputs_path, base_path)?;

    let head = inputs_path
        .map(|path| load_and_check(path, options.head_context))
        .transpose()?;
    let base = base_path
        .zip(options.base_context)
        .map(|(path, context)| load_and_check(path, context))
        .transpose()?;
    for loaded in head.iter().chain(&base) {
        warn_history(loaded);
    }

    let mut head = head.unwrap_or_default();
    let mut base = base.unwrap_or_default();
    let deferred_base = options.base_context.is_none() && base_path.is_some();
    if deferred_base
        && head
            .runtime
            .as_ref()
            .and_then(|r| r.facts.as_ref())
            .is_none()
    {
        return Err("--inputs-base requires --inputs with runtime data.".to_string());
    }

    let links = std::mem::take(&mut head.diagrams)
        .into_iter()
        .filter_map(|d| d.facts.map(|facts| facts.links_source))
        .collect();
    let runtime = head
        .runtime
        .take()
        .zip(inputs_path)
        .map(|(runtime, path)| {
            let text = |value: Option<&str>| value.map(str::to_string);
            Ok::<_, String>(CliRuntimeInputs {
                head: runtime,
                head_manifest_dir: manifest_dir(path)?,
                base_manifest_path: text(
                    base_path.filter(|_| deferred_base || base.runtime.is_some()),
                ),
                deferred_base,
                allow_revision_mismatch: options.allow_revision_mismatch,
                repo_path: options
                    .repo_path
                    .filter(|p| !p.as_os_str().is_empty())
                    .map(Path::to_path_buf),
                base_revision: text(options.base_revision),
                head_revision: text(options.head_revision),
            })
        })
        .transpose()?;

    let base_runtime = base.runtime.take();
    let (measured, base_coverage) = archlens_inputs::from_bundles(base, head);
    Ok(LoadedCliBundleInputs {
        links,
        runtime,
        base_runtime,
        base_coverage,
        measured,
    })
}

// @topic external-input-connectors
pub fn saved_inputs(
    data: &ReviewViewsData,
    args: &crate::args::ParsedArgs,
    defer_base: bool,
) -> Result<LoadedCliBundleInputs, String> {
    let inputs_path = args.non_empty("inputs");
    let inputs_base_path = args.non_empty("inputs-base");
    if inputs_path.is_none() && inputs_base_path.is_none() {
        return Ok(LoadedCliBundleInputs::default());
    }
    let allow = args.flag("allow-revision-mismatch");
    let base = (!defer_base && inputs_base_path.is_some())
        .then(|| build_report_capture_context(data, allow, "base", None));
    load_cli_bundle_inputs(LoadBundleInputsOptions {
        inputs_path,
        inputs_base_path,
        head_context: &build_report_capture_context(data, allow, "head", None),
        base_context: base.as_ref(),
        allow_revision_mismatch: allow,
        allow_external_inputs: args.flag("allow-external-inputs"),
        require_inputs_for_base: false,
        repo_path: None,
        base_revision: None,
        head_revision: None,
    })
}

#[cfg(test)]
mod tests {
    //! Expected values are what `loadCliBundleInputs` gives for the same files.
    use archlens_core::util::hash;
    use serde_json::json;

    use super::*;

    #[test]
    fn a_measured_file_that_fails_a_check_is_never_evidence() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("m.json");
        let load = |gates: serde_json::Value, allow: bool| {
            let gates = gates.to_string();
            std::fs::write(dir.path().join("g.json"), &gates).unwrap();
            let manifest = json!({"schemaVersion": 1, "inputs": [
                {"kind": "gates", "path": "g.json", "sha256": hash(&gates), "revision": "ffff"},
            ]});
            std::fs::write(&path, manifest.to_string()).unwrap();
            let context = CaptureContext {
                head_revision: Some("abc123".to_string()),
                allow_revision_mismatch: allow,
                ..CaptureContext::default()
            };
            load_cli_bundle_inputs(LoadBundleInputsOptions {
                inputs_path: path.to_str(),
                inputs_base_path: None,
                head_context: &context,
                base_context: Some(&context),
                allow_revision_mismatch: allow,
                allow_external_inputs: false,
                require_inputs_for_base: true,
                repo_path: None,
                base_revision: None,
                head_revision: None,
            })
        };
        let gates = json!({
            "schemaVersion": 1,
            "command": "make",
            "gates": [
                { "id": "lint", "passed": true, "label": "Lint" },
                { "id": "t", "passed": false, "detail": "2 failed", "source": "ci" }
            ]
        });

        assert_eq!(
            load(gates.clone(), false).unwrap_err(),
            "gates: revision mismatch (ffff does not match capture head revision abc123). Pass --allow-revision-mismatch to proceed."
        );
        assert_eq!(
            load(json!({"schemaVersion": 2}), true).unwrap_err(),
            "Revision: mismatch (ffff does not match capture head abc123). Content check: not available. Missing input: g.json (unknown-format; Outcome check reports gates as not measured). (gatesDocument.schemaVersion must be 1)"
        );
        let allowed = load(gates, true).unwrap().measured.gates;
        assert_eq!(
            serde_json::to_value(allowed).unwrap(),
            json!({
                "head": {
                    "schemaVersion": 1,
                    "connectorId": "gates",
                    "facts": {
                        "schemaVersion": 1,
                        "sourcePath": "g.json",
                        "command": "make",
                        "totalGates": 2,
                        "passedGates": 1,
                        "failedGates": 1,
                        "gates": [
                            { "id": "lint", "label": "Lint", "passed": true },
                            { "id": "t", "passed": false, "detail": "2 failed", "source": "ci" }
                        ],
                        "revision": "ffff"
                    },
                    "checks": {
                        "revision": {
                            "status": "mismatch",
                            "expectedRevision": "abc123",
                            "actualRevision": "ffff"
                        },
                        "content": {
                            "status": "not-available",
                            "kind": "not-available",
                            "matchedFiles": 0,
                            "mappedFiles": 0
                        },
                        "presence": "present",
                        "schema": "accepted",
                        "inputs": [
                            {
                                "kind": "gates",
                                "path": "g.json",
                                "presence": "present",
                                "schema": "accepted",
                                "bytes": 149
                            }
                        ],
                        "missingInputs": []
                    },
                    "statusLines": [
                        "Revision: mismatch (ffff does not match capture head abc123).",
                        "Content check: not available."
                    ]
                }
            })
        );
    }
}
