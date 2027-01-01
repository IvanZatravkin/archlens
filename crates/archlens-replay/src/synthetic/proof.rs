use std::collections::{HashMap, HashSet};

use archlens_core::{Analysis, FileInfo, SourceNode};
use serde_json::{Map, Value, json};

fn proof_rank(level: &str) -> u8 {
    match level {
        "fault" => 6,
        "not-checked" => 5,
        "authored" => 4,
        "syntactic-rust" | "syntactic-python" => 3,
        "ir-wgsl" => 2,
        "verified-message" => 1,
        "verified-ts" => 0,
        _ => 5,
    }
}

pub(super) fn is_verified_proof(level: &str) -> bool {
    matches!(
        level,
        "verified-ts" | "ir-wgsl" | "verified-message" | "syntactic-rust" | "syntactic-python"
    )
}

pub(super) fn worst_proof<'a>(levels: &[&'a str]) -> &'a str {
    let mut worst = "verified-ts";
    for &lvl in levels {
        if proof_rank(lvl) > proof_rank(worst) {
            worst = lvl;
        }
    }
    worst
}

pub(super) fn push_finding(
    findings: &mut Vec<Value>,
    level: &str,
    what: &str,
    message: &str,
    fault: bool,
) {
    findings.push(json!({
        "level": level,
        "what": what,
        "message": message,
        "fault": fault,
    }));
}

pub(super) fn make_anchor_json(file: &str, line: u32) -> Value {
    json!({
        "at": "head",
        "file": file,
        "lines": line.to_string(),
    })
}

pub(super) fn verify_type_entry(
    type_id: &str,
    label: &str,
    (file, line): (&str, u32),
    authored_def: Option<&str>,
    file_info_by_path: &HashMap<&str, &FileInfo>,
    nodes_by_file: &HashMap<&str, Vec<&SourceNode>>,
    findings: &mut Vec<Value>,
) -> (Value, bool) {
    let what = format!("type {type_id}");
    let panel_id = format!("type-{type_id}");
    let export_sig = file_info_by_path
        .get(file)
        .and_then(|fi| fi.exports.get(label));
    let line_node = nodes_by_file.get(file).and_then(|nodes| {
        nodes
            .iter()
            .copied()
            .find(|n| n.location.line <= line && n.location.end_line >= line && n.name == label)
            .or_else(|| {
                nodes
                    .iter()
                    .copied()
                    .find(|n| n.location.line == line && n.location.end_line == line)
            })
    });

    let (proof, proof_detail, definition, authored_definition, has_ts_source) = if let Some(None) =
        export_sig
    {
        let detail = format!("TS signature unavailable for \"{label}\"");
        push_finding(findings, "warn", &what, &detail, false);
        (
            "not-checked",
            detail,
            authored_def.unwrap_or(label).to_string(),
            None,
            false,
        )
    } else {
        let derived_def = export_sig
            .and_then(Option::as_deref)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                line_node
                    .map(|n| n.signature.as_str())
                    .filter(|s| !s.is_empty())
            });
        match derived_def {
            None => {
                let detail = format!("no TS signature extracted at {file}:{line}");
                push_finding(findings, "warn", &what, &detail, false);
                (
                    "not-checked",
                    detail,
                    authored_def.unwrap_or(label).to_string(),
                    None,
                    false,
                )
            }
            Some(derived) => match authored_def {
                None => {
                    let detail = format!("verified TS type/signature in {file}");
                    push_finding(findings, "pass", &what, &detail, false);
                    ("verified-ts", detail, derived.to_string(), None, true)
                }
                Some(authored) => {
                    if let Some((a, d)) = super::definitions::arities_contradict(authored, derived)
                    {
                        let msg = format!(
                            "parameter arity {} contradicts derived signature arity {} ({derived})",
                            super::definitions::format_arity_range(a),
                            super::definitions::format_arity_range(d)
                        );
                        push_finding(findings, "fail", &what, &msg, true);
                        ("fault", msg, derived.to_string(), None, false)
                    } else if !super::definitions::types_match_semantically(authored, derived) {
                        let detail =
                            "authored type text differs from derived signature; both shown";
                        push_finding(
                            findings,
                            "warn",
                            &what,
                            &format!("{detail} (authored: {authored}; derived: {derived})"),
                            false,
                        );
                        (
                            "not-checked",
                            detail.to_string(),
                            derived.to_string(),
                            Some(authored.to_string()),
                            true,
                        )
                    } else {
                        let detail = format!("verified TS type/signature in {file}");
                        push_finding(findings, "pass", &what, &detail, false);
                        ("verified-ts", detail, derived.to_string(), None, true)
                    }
                }
            },
        }
    };

    let mut obj = Map::new();
    obj.insert("id".to_string(), json!(type_id));
    obj.insert("label".to_string(), json!(label));
    obj.insert("kind".to_string(), json!("ts"));
    obj.insert("proof".to_string(), json!(proof));
    obj.insert("proofDetail".to_string(), json!(proof_detail));
    obj.insert("definition".to_string(), json!(definition));
    if let Some(ad) = authored_definition {
        obj.insert("authoredDefinition".to_string(), json!(ad));
    }
    obj.insert("panelId".to_string(), json!(panel_id));
    (Value::Object(obj), has_ts_source)
}

pub(super) fn check_call_flow(
    analysis: &Analysis,
    caller_file: &str,
    caller_line: u32,
    to_box_id: &str,
    to_scope: &HashSet<String>,
    nodes_by_id: &HashMap<&str, &SourceNode>,
) -> (&'static str, String, Option<usize>) {
    let mut matched = 0usize;
    let mut overlapping_total = 0usize;
    let mut unresolved = false;
    let mut all_concrete_outside = true;

    for edge in &analysis.edges {
        if edge.kind != "calls" && edge.kind != "constructs" {
            continue;
        }
        let hits_line = if let Some(ref occs) = edge.occurrences {
            occs.iter().any(|o| {
                o.location.file == caller_file
                    && super::anchors::spans_overlap_lines(
                        o.location.line,
                        o.location.end_line,
                        caller_line,
                        caller_line,
                    )
            })
        } else {
            edge.evidence.iter().any(|ev| {
                ev.file == caller_file
                    && super::anchors::spans_overlap_lines(
                        ev.line,
                        ev.end_line,
                        caller_line,
                        caller_line,
                    )
            })
        };
        if !hits_line {
            continue;
        }
        overlapping_total += 1;
        if edge.certainty == "compiler" && to_scope.contains(&edge.target) {
            matched += 1;
            continue;
        }
        let target_node = nodes_by_id.get(edge.target.as_str()).copied();
        let is_concrete_outside = edge.certainty == "compiler"
            && target_node.is_some_and(|n| {
                !n.file.ends_with(".d.ts") && super::anchors::is_concrete_callable_kind(&n.kind)
            });
        if !is_concrete_outside {
            all_concrete_outside = false;
            unresolved = true;
        }
    }

    if matched > 0 {
        let detail = format!(
            "verified (TypeScript): {matched} call{} targeting {to_box_id}",
            if matched == 1 { "" } else { "s" }
        );
        return ("verified-ts", detail, Some(matched));
    }

    if overlapping_total == 0 {
        let has_unknown_at_line = analysis
            .unknowns
            .iter()
            .any(|u| u.file == caller_file && u.line == caller_line && u.kind.contains("call"));
        if has_unknown_at_line {
            return (
                "not-checked",
                "not checked: unresolved call or indirect callback reference".to_string(),
                None,
            );
        }
        return (
            "fault",
            format!("no call or construct sites at anchored lines ({caller_file}:{caller_line})"),
            Some(0),
        );
    }

    if !unresolved && all_concrete_outside {
        return (
            "fault",
            format!("anchored call(s) resolve to concrete targets outside {to_box_id}"),
            Some(0),
        );
    }

    (
        "not-checked",
        "not checked: unresolved call or indirect callback reference".to_string(),
        None,
    )
}
