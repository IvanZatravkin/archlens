use indexmap::IndexSet;
use serde_json::Value;

use crate::formats::model::{
    FRAME_ACCESS_MODES, FRAME_LOAD_OPS, FRAME_STEP_KINDS, FRAME_STORE_OPS, GpuFrameAccessFact,
    GpuFrameMeasuredFlags, GpuFramePassAnchor, GpuFramePassFact,
};
use archlens_core::js::number_to_string;
use archlens_core::validate::{
    as_object, assert_allowed_keys, assert_boolean, assert_finite_number, assert_non_empty_string,
    assert_non_negative_int, assert_one_of, assert_optional_string, safe_integer,
};

fn assert_positive_int(value: Option<&Value>, where_: &str) -> Result<f64, String> {
    safe_integer(value)
        .filter(|&n| n >= 1.0)
        .ok_or_else(|| format!("{where_} must be a positive integer"))
}

fn validate_pass_anchor(value: Option<&Value>, where_: &str) -> Result<GpuFramePassAnchor, String> {
    let obj = as_object(value, where_)?;
    assert_allowed_keys(obj, &["file", "line", "endLine"], where_)?;
    let file = assert_non_empty_string(obj.get("file"), &format!("{where_}.file"))?;
    let line = assert_positive_int(obj.get("line"), &format!("{where_}.line"))?;
    let end_line = obj
        .get("endLine")
        .map(|v| assert_positive_int(Some(v), &format!("{where_}.endLine")))
        .transpose()?;
    if let Some(end) = end_line.filter(|&end| end < line) {
        return Err(format!(
            "{where_}.endLine ({}) precedes line ({})",
            number_to_string(end),
            number_to_string(line)
        ));
    }
    // A line beyond `u32` saturates, and stays beyond the end of any captured file.
    Ok(GpuFramePassAnchor {
        file: file.to_string(),
        line: line as u32,
        end_line: end_line.map(|n| n as u32),
    })
}

fn validate_access_fact(value: &Value, where_: &str) -> Result<GpuFrameAccessFact, String> {
    let obj = as_object(Some(value), where_)?;
    assert_allowed_keys(obj, &["resource", "mode", "slot", "version"], where_)?;
    let resource = assert_non_empty_string(obj.get("resource"), &format!("{where_}.resource"))?;
    let mode = assert_one_of(
        obj.get("mode"),
        &FRAME_ACCESS_MODES,
        &format!("{where_}.mode"),
    )?;
    let text = |key: &str| {
        assert_optional_string(obj.get(key), &format!("{where_}.{key}"))
            .map(|v| v.map(str::to_string))
    };
    Ok(GpuFrameAccessFact {
        resource: resource.to_string(),
        mode: mode.to_string(),
        slot: text("slot")?,
        version: text("version")?,
    })
}

pub(super) fn validate_pass(
    value: &Value,
    where_: &str,
    measured: &GpuFrameMeasuredFlags,
    seen_ids: &mut IndexSet<String>,
) -> Result<GpuFramePassFact, String> {
    let p = as_object(Some(value), where_)?;
    assert_allowed_keys(
        p,
        &[
            "id",
            "kind",
            "recordedOps",
            "encodedPasses",
            "target",
            "targets",
            "loadOp",
            "storeOp",
            "executed",
            "durationUs",
            "accesses",
            "anchor",
        ],
        where_,
    )?;
    let at = |key: &str| format!("{where_}.{key}");
    let id = assert_non_empty_string(p.get("id"), &at("id"))?;
    if !seen_ids.insert(id.to_string()) {
        return Err(format!("Duplicate pass id: {id}"));
    }
    let kind = assert_one_of(p.get("kind"), &FRAME_STEP_KINDS, &at("kind"))?;

    if (p.contains_key("recordedOps") || p.contains_key("encodedPasses")) && !measured.pass_counts {
        return Err(format!(
            "{where_}: recordedOps/encodedPasses cannot be supplied when measured.passCounts is false"
        ));
    }
    let count = |key: &str| {
        p.get(key)
            .map(|v| assert_non_negative_int(Some(v), &at(key)).map(|n| n as u64))
            .transpose()
    };
    let recorded_ops = count("recordedOps")?;
    let encoded_passes = count("encodedPasses")?;

    let target = assert_optional_string(p.get("target"), &at("target"))?.map(str::to_string);
    let targets = p
        .get("targets")
        .map(|v| {
            let items = v
                .as_array()
                .filter(|items| !items.is_empty())
                .ok_or_else(|| format!("{where_}.targets must be a nonempty array"))?;
            items
                .iter()
                .enumerate()
                .map(|(i, t)| {
                    assert_non_empty_string(Some(t), &format!("{where_}.targets[{i}]"))
                        .map(str::to_string)
                })
                .collect::<Result<Vec<_>, _>>()
        })
        .transpose()?;
    let one_of = |key: &str, allowed: &[&str]| {
        p.get(key)
            .map(|v| assert_one_of(Some(v), allowed, &at(key)).map(str::to_string))
            .transpose()
    };
    let load_op = one_of("loadOp", &FRAME_LOAD_OPS)?;
    let store_op = one_of("storeOp", &FRAME_STORE_OPS)?;
    let executed = p
        .get("executed")
        .map(|v| assert_boolean(Some(v), &at("executed")))
        .transpose()?;

    let duration_us = match p.get("durationUs") {
        None => None,
        Some(_) if !measured.timestamps => {
            return Err(format!(
                "{where_}.durationUs cannot be supplied when measured.timestamps is false"
            ));
        }
        Some(v) => Some(assert_finite_number(
            Some(v),
            &at("durationUs"),
            0.0,
            f64::INFINITY,
        )?),
    };

    let accesses = match p.get("accesses") {
        None => None,
        Some(_) if !measured.resource_accesses => {
            return Err(format!(
                "{where_}.accesses cannot be supplied when measured.resourceAccesses is false"
            ));
        }
        Some(Value::Array(items)) => Some(
            items
                .iter()
                .enumerate()
                .map(|(i, a)| validate_access_fact(a, &format!("{where_}.accesses[{i}]")))
                .collect::<Result<Vec<_>, _>>()?,
        ),
        Some(_) => return Err(format!("{where_}.accesses must be an array")),
    };

    Ok(GpuFramePassFact {
        id: id.to_string(),
        kind: kind.to_string(),
        recorded_ops,
        encoded_passes,
        target,
        targets,
        load_op,
        store_op,
        executed,
        duration_us,
        accesses,
        anchor: validate_pass_anchor(p.get("anchor"), &at("anchor"))?,
    })
}
