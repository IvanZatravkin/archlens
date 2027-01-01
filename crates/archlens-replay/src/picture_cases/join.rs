use super::outcome::{Answer, Fail, Outcome};
use super::read::{arg, field, out, replay};
use super::workspace::warmed;
use archlens_core::ReviewViewsData;
use archlens_core::connectors::model::ConnectorResult;
use archlens_inputs::join::*;
use serde_json::{Value, json};

fn context(a: &[Value]) -> Outcome {
    let c = build_report_capture_context(
        &arg(a, 0)?,
        arg::<Option<bool>>(a, 1)?.unwrap_or(false),
        &arg::<Option<String>>(a, 2)?.unwrap_or_else(|| "head".into()),
        arg(a, 3)?,
    );
    let mut object = serde_json::Map::new();
    let mut put = |key: &str, value: Value| {
        if !value.is_null() {
            object.insert(key.to_string(), value);
        }
    };
    put("headRevision", json!(c.head_revision));
    put("revisionSide", json!(c.revision_side));
    put("capturedFiles", json!(c.captured_files));
    put("capturedHashes", json!(c.captured_hashes));
    put("capturedLineCounts", json!(c.captured_line_counts));
    put("capturedPaths", json!(c.captured_paths));
    put("allowRevisionMismatch", json!(c.allow_revision_mismatch));
    put("maxFileBytes", json!(c.max_file_bytes));
    Ok(Value::Object(object).into())
}

fn options(value: &Value) -> Result<RuntimeJoinOptions, Fail> {
    if value.is_null() {
        return Ok(RuntimeJoinOptions::default());
    }
    Ok(RuntimeJoinOptions {
        source_root: field(value, "sourceRoot")?,
        folder_depth: field(value, "folderDepth")?,
        side: field(value, "side")?,
    })
}

fn attach(a: &[Value], warm: &[(String, Option<u32>)]) -> Outcome {
    let mut data: ReviewViewsData = arg(a, 0)?;
    let folders = warmed(&data, warm);
    let inputs = &a[1];
    let base = &inputs["base"];
    let read = |context: &_| -> Result<LoadedRuntimeInputs, String> {
        // The manifest is read once per context; the recorded answers are told apart by revision side.
        let side: &archlens_core::connectors::checks::CaptureContext = context;
        let table = base["read"]["$fn"].as_array().expect("a recorded callback");
        let row = table
            .iter()
            .find(|row| row[0][0]["revisionSide"].as_str() == side.revision_side.as_deref())
            .expect("a recorded read of this side");
        let loaded = &row[1];
        Ok(LoadedRuntimeInputs {
            results: serde_json::from_value(loaded["results"].clone())
                .map_err(|e| e.to_string())?,
            runtime: serde_json::from_value(loaded["runtime"].clone())
                .map_err(|e| e.to_string())?,
        })
    };
    let ancestry = |from: Option<&str>, to: Option<&str>| {
        replay(&inputs["checkAncestry"], json!([from, to]))
            .as_str()
            .filter(|status| ["ancestor", "not-ancestor", "unchecked"].contains(status))
            .map(str::to_string)
    };
    let base_source = if base.is_null() {
        None
    } else {
        Some(BaseRuntimeSource {
            manifest_path: field(base, "manifestPath")?,
            manifest_dir: field(base, "manifestDir")?,
            read: &read,
        })
    };
    attach_runtime(
        &mut data,
        &RuntimeAttachInputs {
            head: field(inputs, "head")?,
            head_manifest_dir: field(inputs, "headManifestDir")?,
            base: base_source,
            allow_revision_mismatch: field::<Option<bool>>(inputs, "allowRevisionMismatch")?
                .unwrap_or(false),
            check_ancestry: (!inputs["checkAncestry"].is_null()).then_some(&ancestry as _),
        },
        &folders,
    )?;
    Ok(Answer {
        result: Value::Null,
        after: Some(serde_json::to_value(&data).map_err(|e| Fail::Harness(e.to_string()))?),
    })
}

pub(super) fn call(name: &str, a: &[Value], warm: &[(String, Option<u32>)]) -> Option<Outcome> {
    let text = |i: usize| arg::<Option<String>>(a, i);
    let run = || -> Outcome {
        match name {
            "buildReportCaptureContext" => context(a),
            "runtimeFactsFromConnectorResult" => {
                let report: ReviewViewsData = arg(a, 1)?;
                runtime_facts_from_connector_result(
                    &arg(a, 0)?,
                    &report,
                    &options(a.get(2).unwrap_or(&Value::Null))?,
                    &warmed(&report, warm),
                )
                .map_err(Fail::from)
                .and_then(out)
            }
            "inferAncestryFromReport" => out(infer_ancestry_from_report(
                &arg(a, 0)?,
                text(1)?.as_deref(),
                text(2)?.as_deref(),
            )),
            "buildRuntimeDeltaFromConnectorResults" => {
                let o = &a[0];
                let report: ReviewViewsData = field(o, "report")?;
                let head: ConnectorResult<_> = field(o, "headRuntime")?;
                let base: Option<ConnectorResult<_>> = field(o, "baseRuntime")?;
                build_runtime_delta_from_connector_results(
                    BuildRuntimeDeltaOptions {
                        report: &report,
                        head_runtime: &head,
                        base_runtime: base.as_ref(),
                        head_manifest_dir: field(o, "headManifestDir")?,
                        base_manifest_dir: field(o, "baseManifestDir")?,
                        ancestry: field(o, "ancestry")?,
                        threshold: super::delta::threshold(&o["threshold"])?,
                        folder_depth: field(o, "folderDepth")?,
                        source_root: field(o, "sourceRoot")?,
                    },
                    &warmed(&report, warm),
                )
                .map_err(Fail::from)
                .and_then(out)
            }
            "attachRuntime" => attach(a, warm),
            _ => Err(Fail::Harness("unknown".into())),
        }
    };
    [
        "buildReportCaptureContext",
        "runtimeFactsFromConnectorResult",
        "inferAncestryFromReport",
        "buildRuntimeDeltaFromConnectorResults",
        "attachRuntime",
    ]
    .contains(&name)
    .then(run)
}
