use super::outcome::{Fail, Outcome};
use super::read::{arg, field, out, replay};
use archlens_core::runtime::model::*;
use archlens_runtime::runtime::delta::*;
use serde_json::{Value, json};

fn partition<T>(a: &[Value]) -> Outcome
where
    T: DeltaRow + serde::de::DeserializeOwned + serde::Serialize,
{
    let rows: Vec<T> = arg(a, 0)?;
    let parts = partition_delta_rows(
        &rows,
        |row| {
            let asked = serde_json::to_value(row).expect("a row");
            replay(&a[1], json!([asked])).as_f64().unwrap_or(f64::NAN)
        },
        arg(a, 2)?,
        arg(a, 3)?,
    );
    out(json!({ "shown": parts.shown, "rest": parts.rest }))
}

pub(super) fn strings(input: &Value, key: &str) -> Result<Vec<String>, Fail> {
    Ok(field::<Option<Vec<String>>>(input, key)?.unwrap_or_default())
}

pub(super) fn threshold(value: &Value) -> Result<Option<RuntimeDeltaThresholdOverride>, Fail> {
    if value.is_null() {
        return Ok(None);
    }
    Ok(Some(RuntimeDeltaThresholdOverride {
        abs_floor: field(value, "absFloor")?,
        relative_factor: field(value, "relativeFactor")?,
        min_share_floor: field(value, "minShareFloor")?,
        source: field(value, "source")?,
    }))
}

pub(super) fn call(name: &str, a: &[Value]) -> Option<Outcome> {
    let text = |i: usize| arg::<Option<String>>(a, i);
    let list = |i: usize| arg::<Option<Vec<String>>>(a, i).map(Option::unwrap_or_default);
    let run = || -> Outcome {
        match name {
            "normalizeScenarioCommand" => out(normalize_scenario_command(
                &arg::<String>(a, 0)?,
                &list(1)?,
                arg::<Option<bool>>(a, 2)?.unwrap_or(false),
                text(3)?.as_deref(),
            )),
            "compareScenarioCommands" => {
                let base_command = text(0)?;
                let head_command = text(1)?;
                let base_strip_paths = list(2)?;
                let head_strip_paths = list(3)?;
                let base_chrome_version = text(4)?;
                let head_chrome_version = text(5)?;
                let base_source_root = text(6)?;
                let head_source_root = text(7)?;
                out(compare_scenario_commands(
                    ScenarioCommandInput {
                        command: base_command.as_deref(),
                        strip_paths: &base_strip_paths,
                        chrome_version: base_chrome_version.as_deref(),
                        source_root: base_source_root.as_deref(),
                    },
                    ScenarioCommandInput {
                        command: head_command.as_deref(),
                        strip_paths: &head_strip_paths,
                        chrome_version: head_chrome_version.as_deref(),
                        source_root: head_source_root.as_deref(),
                    },
                ))
            }
            "partitionDeltaRows" => {
                if a[0][0].get("callerFolder").is_some() {
                    partition::<RuntimeDeltaRouteFact>(a)
                } else {
                    partition::<RuntimeDeltaFolderFact>(a)
                }
            }
            "buildRuntimeDelta" => {
                let input = &a[0];
                let head: RuntimeFacts = field(input, "head")?;
                let base: Option<RuntimeFacts> = field(input, "base")?;
                build_runtime_delta(CompareRuntimeInput {
                    head: &head,
                    base: base.as_ref(),
                    threshold: threshold(&input["threshold"])?,
                    ancestry: field(input, "ancestry")?,
                    scenario: field(input, "scenario")?,
                    base_strip_paths: strings(input, "baseStripPaths")?,
                    head_strip_paths: strings(input, "headStripPaths")?,
                    base_source_root: field(input, "baseSourceRoot")?,
                    head_source_root: field(input, "headSourceRoot")?,
                })
                .map_err(Fail::from)
                .and_then(out)
            }
            _ => Err(Fail::Harness("unknown".into())),
        }
    };
    [
        "normalizeScenarioCommand",
        "compareScenarioCommands",
        "partitionDeltaRows",
        "buildRuntimeDelta",
    ]
    .contains(&name)
    .then(run)
}
