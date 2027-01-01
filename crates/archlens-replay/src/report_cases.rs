//! The Rust side of one recorded report case, for `scripts/rust-report-parity.cjs`.

use std::error::Error;
use std::fs;
use std::path::Path;

use archlens_core::ReviewViewsData;
use archlens_report::engine_anchor::{EnabledParsers, ReportCheckOptions};
use archlens_report::facts::{render_facts_text, report_facts};
use archlens_report::render_text::render_refusal;
use archlens_report::resolve::resolve_report;
use archlens_report_model::doc::{ReportFileError, parse_report_file};
use archlens_report_model::model::ReportModel;
use archlens_report_render::html::render_report_pages;
use archlens_report_render::text::render_report_text;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(tag = "seam", rename_all = "lowercase")]
enum Case {
    Resolve {
        yaml: String,
        data: String,
        options: Value,
    },
    Render {
        model: Box<ReportModel>,
    },
    Facts {
        data: String,
        project: Option<String>,
    },
}

/// The member `key` of the recorded options; absent reads as the type's default.
fn member<T: DeserializeOwned + Default>(value: &Value, key: &str) -> serde_json::Result<T> {
    value
        .get(key)
        .map_or_else(|| Ok(T::default()), T::deserialize)
}

fn check_options(recorded: &Value) -> serde_json::Result<ReportCheckOptions> {
    let parsers = &recorded["parsers"];
    Ok(ReportCheckOptions {
        parsers: EnabledParsers {
            rust: member(parsers, "rust")?,
            wgsl: member(parsers, "wgsl")?,
            tree_sitter: member(parsers, "tree_sitter")?,
            unavailable: member::<Option<_>>(parsers, "unavailable")?.unwrap_or_default(),
        },
        wgsl_config: member(recorded, "wgslConfig")?,
        channels: member(recorded, "channels")?,
        strict: member(recorded, "strict")?,
        tsconfig: member(recorded, "tsconfig")?,
        preview_on_fault: member(recorded, "previewOnFault")?,
        include_type_script: member(recorded, "includeTypeScript")?,
        ..ReportCheckOptions::default()
    })
}

fn read_json<T: DeserializeOwned>(path: &Path) -> Result<T, Box<dyn Error>> {
    let text = fs::read_to_string(path)?;
    serde_json::from_str(&text).map_err(|error| format!("{}: {error}", path.display()).into())
}

/// An error as the recorder writes a thrown TypeScript `Error`.
fn thrown(error: &ReportFileError) -> Value {
    json!({ "error": { "name": "Error", "message": error.to_string() } })
}

fn answer(case: Case, blobs: &Path) -> Result<Value, Box<dyn Error>> {
    let data = |name: &str| read_json::<ReviewViewsData>(&blobs.join(name));
    Ok(match case {
        Case::Resolve {
            yaml,
            data: name,
            options,
        } => {
            let data = data(&name)?;
            let options = check_options(&options)?;
            let result = parse_report_file(&yaml)
                .and_then(|document| resolve_report(&document, &data, Some(&options)));
            match result {
                Ok(result) => serde_json::to_value(result)?,
                Err(error) => thrown(&error),
            }
        }
        Case::Render { model } => {
            // the order the recorder runs them in, so the first error is the same one
            let rendered = render_report_pages(&model)
                .and_then(|pages| Ok((pages, render_report_text(&model)?)));
            match rendered {
                Ok((pages, txt)) => {
                    json!({ "txt": txt, "page": pages.page, "diffs": pages.diffs })
                }
                Err(error) => thrown(&error),
            }
        }
        Case::Facts {
            data: name,
            project,
        } => {
            let data = data(&name)?;
            match render_facts_text(&report_facts(&data), project.as_deref()) {
                Ok(text) => json!({ "text": text }),
                Err(error) => thrown(&error),
            }
        }
    })
}

/// Answers the case in `case_path`, reading its captured data from `blobs`, and writes the answer to `out`.
/// A resolve case whose report `render` refuses also gets the reason in `<out>.refusal.txt`.
pub fn run(case_path: &Path, blobs: &Path, out: &Path) -> Result<(), Box<dyn Error>> {
    let case = read_json(case_path)?;
    if let Case::Resolve { yaml, .. } = &case
        && let Ok(document) = parse_report_file(yaml)
        && let Some(refusal) = render_refusal(&document.root)
    {
        fs::write(out.with_extension("refusal.txt"), refusal)?;
    }
    let value = answer(case, blobs)?;
    fs::write(out, serde_json::to_vec(&value)?)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// TypeScript reads an incomplete review unchecked; Rust refuses it, naming what is missing.
    #[test]
    fn a_review_without_a_required_field_is_refused_by_file_and_field() {
        let dir = std::env::temp_dir().join(format!("report-case-{}", std::process::id()));
        fs::create_dir_all(&dir).expect("folder");
        fs::write(dir.join("review.json"), r#"{"schemaVersion":3}"#).expect("review");
        let case = dir.join("case.json");
        fs::write(&case, r#"{"seam":"facts","data":"review.json"}"#).expect("case");
        let error = run(&case, &dir, &dir.join("out.json")).expect_err("refused");
        fs::remove_dir_all(&dir).expect("removed");
        let message = error.to_string();
        assert!(message.contains("review.json"), "{message}");
        assert!(message.contains("missing field `title`"), "{message}");
    }
}
