//! Converts captured CPU profiles and coverage scripts into runtime analysis models.

use serde_json::Value;

use archlens_core::runtime::model::{
    CpuProfile, CpuProfileCallFrame, CpuProfileNode, V8Coverage, V8CoverageFunction,
    V8CoverageRange, V8CoverageScript,
};

fn text_of(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_string)
}

fn items<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value
        .get(key)
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

fn integer(value: Option<&Value>, missing: i64) -> i64 {
    value.and_then(Value::as_f64).map_or(missing, |n| n as i64)
}

// @topic source-map-runtime
/// The profile is kept as parsed JSON; a frame without a position gets one no source map covers.
pub fn cpu_profile_of(profile: &Value) -> CpuProfile {
    let nodes = items(profile, "nodes")
        .iter()
        .map(|node| {
            let frame = node.get("callFrame").unwrap_or(&Value::Null);
            CpuProfileNode {
                id: integer(node.get("id"), 0),
                call_frame: CpuProfileCallFrame {
                    function_name: text_of(frame, "functionName"),
                    script_id: text_of(frame, "scriptId"),
                    url: text_of(frame, "url"),
                    line_number: integer(frame.get("lineNumber"), i64::MAX),
                    column_number: integer(frame.get("columnNumber"), i64::MAX),
                },
                children: Some(
                    items(node, "children")
                        .iter()
                        .map(|child| integer(Some(child), 0))
                        .collect(),
                ),
            }
        })
        .collect();
    CpuProfile {
        nodes,
        samples: items(profile, "samples")
            .iter()
            .map(|sample| integer(Some(sample), 0))
            .collect(),
        time_deltas: items(profile, "timeDeltas")
            .iter()
            .map(|delta| (!delta.is_null()).then(|| delta.as_f64().unwrap_or(0.0)))
            .collect(),
        start_time: profile.get("startTime").and_then(Value::as_f64),
        end_time: profile.get("endTime").and_then(Value::as_f64),
    }
}

// @topic source-map-runtime
/// Only the first range of a function counts its calls.
pub fn coverage_of(scripts: &[Value]) -> V8Coverage {
    let offset = |value: &Value, key: &str| {
        value
            .get(key)
            .and_then(Value::as_f64)
            .unwrap_or(0.0)
            .max(0.0) as u64
    };
    let result = scripts
        .iter()
        .map(|script| V8CoverageScript {
            script_id: text_of(script, "scriptId"),
            url: text_of(script, "url").unwrap_or_default(),
            functions: items(script, "functions")
                .iter()
                .map(|function| V8CoverageFunction {
                    function_name: text_of(function, "functionName"),
                    ranges: function
                        .get("ranges")
                        .filter(|range| !range.is_null())
                        .map(|_| {
                            items(function, "ranges")
                                .iter()
                                .take(1)
                                .map(|range| V8CoverageRange {
                                    start_offset: offset(range, "startOffset"),
                                    end_offset: offset(range, "endOffset"),
                                    count: range
                                        .get("count")
                                        .and_then(Value::as_f64)
                                        .unwrap_or(0.0),
                                })
                                .collect()
                        }),
                    is_block_coverage: function.get("isBlockCoverage").and_then(Value::as_bool),
                })
                .collect(),
        })
        .collect();
    V8Coverage { result }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parsed_runtime_values_keep_what_typescript_reads() {
        let profile = serde_json::json!({"nodes": [], "samples": [], "timeDeltas": [null, 5]});
        assert_eq!(cpu_profile_of(&profile).time_deltas, [None, Some(5.0)]);
        let scripts = [serde_json::json!({"functions": [{"ranges": [{"count": 2.5}]}, {}]})];
        let functions = &coverage_of(&scripts).result[0].functions;
        assert_eq!(
            functions[0].ranges.as_ref().map(|ranges| ranges[0].count),
            Some(2.5)
        );
        assert_eq!(functions[1].ranges, None);
    }
}
