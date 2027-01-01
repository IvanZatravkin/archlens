//! The Rust side of one recorded `analyze`, `compare` or `buildViews` call, for
//! `scripts/rust-small-parity.cjs`, and the test that replays the answers it approved.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::time::Instant;

use archlens_analysis::execution::ExecutionOptions;
use archlens_analysis::extract_decisions;
use archlens_analysis::review_bundle::{ReviewBundleInputs, assemble_review_bundle};
use archlens_change::compare;
use archlens_core::config::{UserConfig, validate_config_value};
use archlens_core::model::ReviewSources;
use archlens_core::review_bundle::MeasuredInputs;
use archlens_core::{Analysis, FlowSnapshot, build_analysis};
use archlens_engine::{resolve_snapshot_tsconfig, to_engine_snapshot};
use archlens_lang_ts::{collect_typescript_evidence_compact, to_ts_program_input};
use archlens_tsrs::TsProgram;
use archlens_types::Snapshot;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

#[derive(Deserialize)]
struct Case {
    seam: String,
    args: Vec<Value>,
}

impl Case {
    /// A parameter the call left out, or passed as `undefined`, takes the type's default.
    fn arg<T: DeserializeOwned + Default>(&self, index: usize) -> Result<T, String> {
        match self.args.get(index) {
            None | Some(Value::Null) => Ok(T::default()),
            Some(value) => {
                T::deserialize(value).map_err(|error| format!("argument {index}: {error}"))
            }
        }
    }

    fn required<T: DeserializeOwned>(&self, index: usize) -> Result<T, String> {
        let value = self
            .args
            .get(index)
            .ok_or(format!("argument {index} is missing"))?;
        T::deserialize(value).map_err(|error| format!("argument {index}: {error}"))
    }

    fn config(&self, index: usize) -> Result<UserConfig, String> {
        match self.args.get(index) {
            None | Some(Value::Null) => Ok(UserConfig::default()),
            Some(value) => validate_config_value(value).map_err(|error| error.to_string()),
        }
    }
}

/// One program for one side, as `analyze` opens it. `collect` reads what it needs from it.
fn with_program<T: Send>(
    snapshot: &Snapshot,
    config: &UserConfig,
    collect: impl FnOnce(Analysis, &mut dyn FnMut() -> FlowSnapshot) -> T + Send,
) -> Result<T, String> {
    let started = Instant::now();
    let engine = to_engine_snapshot(snapshot, config);
    let (tsconfig, captured) = resolve_snapshot_tsconfig(&engine, config);
    if let Some(project) = &config.project
        && !captured
    {
        return Err(format!("Project config not present in snapshot: {project}"));
    }
    archlens_tsrs::with_ts_stack(|| {
        let program = TsProgram::open(&to_ts_program_input(
            &engine,
            tsconfig.filter(|_| captured),
            true,
        ))
        .map_err(|error| error.to_string())?;
        let diagnostics = program.all_diagnostics();
        let base_url = program.base_url_compatibility().map(str::to_owned);
        let limits = program.resolution_limits();
        program.with_session(|session| {
            let evidence = collect_typescript_evidence_compact(
                session,
                &engine,
                diagnostics,
                base_url,
                limits,
            )?
            .evidence;
            let analysis = build_analysis(&evidence, snapshot, &engine, config, started);
            Ok(collect(analysis, &mut || {
                extract_decisions(session, &evidence)
            }))
        })
    })
}

fn decisions(snapshot: &Snapshot, config: &UserConfig) -> Result<FlowSnapshot, String> {
    with_program(snapshot, config, |_, decisions| decisions())
}

fn build_views(case: &Case) -> Result<Value, String> {
    let base: Snapshot = case.required(0)?;
    let head: Snapshot = case.required(1)?;
    let config = case.config(2)?;
    let renames: BTreeMap<String, String> = case.arg(3)?;
    ExecutionOptions::from_config(config.execution.as_ref())?;
    // The same text on both sides is one analysis in TypeScript, and one borrowed snapshot here.
    let head = if case.args[0] == case.args[1] {
        &base
    } else {
        &head
    };
    let data = assemble_review_bundle(
        &base,
        head,
        ReviewBundleInputs {
            config: config.clone(),
            renames: renames.clone(),
            title: String::new(),
            measured: MeasuredInputs::default(),
            history: None,
            on_phase: &mut |_, _| {},
            analysis_in_workers: false,
        },
    )
    .map_err(|error| error.to_string())?;
    let title = data.review.title.clone();
    let mut answer = serde_json::to_value(data).map_err(|error| error.to_string())?;
    let members = answer
        .as_object_mut()
        .ok_or("the bundle is not an object")?;
    members.insert("title".into(), title.into());
    // The commands add the Rust graph; `buildViews` itself does not.
    members.remove("rust");
    // Renamed decisions are canonicalized only in TypeScript so far.
    if renames.is_empty() {
        let before = decisions(&base, &config)?;
        let after = if std::ptr::eq(&base, head) {
            before.clone()
        } else {
            decisions(head, &config)?
        };
        members.insert(
            "decisions".into(),
            json!({ "schemaVersion": 1, "base": before, "head": after }),
        );
    }
    Ok(answer)
}

fn answer(case: &Case) -> Result<Value, String> {
    let value = match case.seam.as_str() {
        "buildViews" => return build_views(case),
        "analyze" => {
            let analysis =
                with_program(&case.required(0)?, &case.config(1)?, |analysis, _| analysis)?;
            serde_json::to_value(analysis)
        }
        "compare" => {
            let base_source: Snapshot = case.required(2)?;
            let head_source: Snapshot = case.required(3)?;
            let mut review = compare(
                &case.required(0)?,
                &case.required(1)?,
                &base_source,
                &head_source,
                &case.config(4)?,
                &case.arg(5)?,
            );
            // `compare` leaves the captured texts to its caller, as TypeScript's does not.
            review.sources = ReviewSources {
                base: base_source.files.into_iter().collect(),
                head: head_source.files.into_iter().collect(),
            };
            serde_json::to_value(review)
        }
        other => return Err(format!("unknown seam {other}")),
    };
    value.map_err(|error| error.to_string())
}

/// `{"result": …}` or `{"error": message}`, so a refusal is an answer and a crash is not.
fn written(case: &Case) -> Value {
    match answer(case) {
        Ok(result) => json!({ "result": result }),
        Err(message) => json!({ "error": message }),
    }
}

pub fn run(case: &Path, out: &Path) {
    let text = fs::read_to_string(case).expect("read the case");
    let case: Case = serde_json::from_str(&text).expect("parse the case");
    let text = archlens_core::js::to_js_json_string(&written(&case)).expect("serialize the answer");
    fs::write(out, text).expect("write the answer");
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead, BufReader};

    use flate2::read::GzDecoder;

    use super::*;

    #[derive(Deserialize)]
    struct Approved {
        origin: String,
        #[serde(flatten)]
        case: Case,
        answer: Value,
    }

    /// The answer's text without the measured times, so that key order counts.
    fn untimed(mut value: Value) -> String {
        fn zero(value: &mut Value) {
            match value {
                Value::Array(items) => items.iter_mut().for_each(zero),
                Value::Object(members) => {
                    for (key, member) in members {
                        if key == "elapsedMs" {
                            *member = 0.into();
                        } else {
                            zero(member);
                        }
                    }
                }
                _ => {}
            }
        }
        zero(&mut value);
        archlens_core::js::to_js_json_string(&value).expect("serialize answer")
    }

    #[test]
    fn approved_answers() {
        let folder = Path::new(env!("CARGO_MANIFEST_DIR")).join("small-cases");
        let mut differ = Vec::new();
        let mut replayed = 0;
        let write = "write them with `node scripts/rust-small-parity.cjs --approve`";
        let entries = fs::read_dir(&folder)
            .unwrap_or_else(|error| panic!("no approved cases in {folder:?}: {error}; {write}"));
        for entry in entries {
            let path = entry.expect("list the cases").path();
            let file = fs::File::open(&path).expect("open the cases");
            for line in BufReader::new(GzDecoder::new(file)).lines() {
                let line = line.expect("read a case");
                let approved: Approved = serde_json::from_str(&line).expect("parse a case");
                replayed += 1;
                if untimed(written(&approved.case)) != untimed(approved.answer) {
                    differ.push(format!("{} in {}", approved.origin, path.display()));
                }
            }
        }
        assert_eq!(
            replayed, 806,
            "incomplete approved cases in {folder:?}; {write}"
        );
        println!("Replayed {replayed} approved answers.");
        assert!(
            differ.is_empty(),
            "{} of {replayed} differ: {differ:#?}",
            differ.len()
        );
    }
}
