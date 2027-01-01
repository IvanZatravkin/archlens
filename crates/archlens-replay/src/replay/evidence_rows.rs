use std::collections::{HashMap, HashSet};

use archlens_analysis::{DecisionNormalisedOutput, ExecutionNormalisedOutput};
use archlens_core::model::{Analysis, Unknown};
use archlens_types::ts_types::{
    DeclarationEvidence, EngineLimit, ModuleEvidence, ModuleObservation, SymbolRelationFact,
    TypeScriptCollectionOutput,
};
use serde_json::{Value, json};

use crate::synthetic::{normalize_type_def_for_comparison, parse_signature_arity};

use super::rows::RowWriter;

pub(super) struct EvidenceRows {
    pub(super) violations: Vec<String>,
    pub(super) unresolved_indices: HashSet<usize>,
}

pub(super) fn emit_evidence_rows(
    rows: &mut RowWriter,
    ts_out: &TypeScriptCollectionOutput,
    analysis: &Analysis,
    exec_out: &ExecutionNormalisedOutput,
    dec_out: &DecisionNormalisedOutput,
) -> EvidenceRows {
    let mut violations = Vec::new();
    let mut sig_limits = signature_limits(&analysis.unknowns);
    emit_declaration_rows(rows, &ts_out.evidence.declarations);
    emit_module_rows(
        rows,
        &ts_out.evidence.modules,
        &mut sig_limits,
        &mut violations,
    );
    emit_module_sites(rows, &ts_out.evidence.module_sites);
    let mut unknown_counts = emit_unknown_rows(rows, &analysis.unknowns);
    let unresolved_indices = emit_symbol_sites(rows, ts_out, &mut unknown_counts, &mut violations);
    emit_legacy_rows(rows, &ts_out.symbol_relations);
    emit_diagnostic_rows(rows, &analysis.diagnostics);
    emit_limits(
        rows,
        &ts_out.limits,
        &exec_out.normalised.limits,
        &dec_out.normalised.limits,
    );
    EvidenceRows {
        violations,
        unresolved_indices,
    }
}

fn signature_limits(unknowns: &[Unknown]) -> HashMap<String, usize> {
    let mut sig_limits = HashMap::new();
    for unknown in unknowns {
        if unknown.kind == "signature-unavailable" {
            let key = serde_json::to_string(&json!([unknown.file, unknown.line, unknown.detail]))
                .unwrap();
            *sig_limits.entry(key).or_insert(0) += 1;
        }
    }
    sig_limits
}

fn emit_arity(rows: &mut RowWriter, kind: &str, key: Value, text: Option<&str>) {
    let norm = text.map(normalize_type_def_for_comparison);
    let range = text
        .and_then(parse_signature_arity)
        .map(|range| match range.max {
            Some(max) => json!([range.min, max]),
            None => json!([range.min, "Infinity"]),
        });
    rows.emit("arity", json!([kind, key]), json!([norm, range]));
}

fn emit_declaration_rows(rows: &mut RowWriter, declarations: &[DeclarationEvidence]) {
    for decl in declarations {
        let ref_val = serde_json::to_value(&decl.decl_ref).unwrap();
        emit_arity(rows, "signature", ref_val.clone(), Some(&decl.signature));
        let ev0 = decl.signature_evidence.first();
        rows.emit(
            "signature",
            ref_val,
            json!([
                decl.signature,
                ev0.map(|e| e.status.as_str()),
                ev0.map(|e| e.basis.as_str())
            ]),
        );
    }
}

fn emit_module_rows(
    rows: &mut RowWriter,
    modules: &[ModuleEvidence],
    sig_limits: &mut HashMap<String, usize>,
    violations: &mut Vec<String>,
) {
    for module in modules {
        rows.emit("file", json!(module.file), json!(module.lines));
        for exp in &module.exports {
            let key = json!([module.file, exp.name]);
            rows.emit(
                "export-target",
                key.clone(),
                exp.target
                    .as_ref()
                    .map(|target| serde_json::to_value(target).unwrap())
                    .unwrap_or(Value::Null),
            );
            emit_arity(
                rows,
                "export-signature",
                key.clone(),
                exp.signature.as_deref(),
            );
            let status = exp.signature_evidence.as_ref().map(|e| e.status.as_str());
            rows.emit(
                "export-signature",
                key.clone(),
                json!([exp.signature, status]),
            );
            if let Some(ref ev) = exp.signature_evidence
                && ev.status == "unavailable"
            {
                if ev
                    .detail
                    .as_deref()
                    .is_none_or(|detail| detail.trim().is_empty())
                    || ev.location.file.is_empty()
                    || ev.location.line == 0
                    || ev.location.end <= ev.location.start
                {
                    violations.push("unavailable export lacks a reason or span".to_string());
                }
                rows.emit("export-limit", key, serde_json::to_value(ev).unwrap());
                if exp.target.is_none() {
                    let key = serde_json::to_string(&json!([
                        ev.location.file,
                        ev.location.line,
                        format!(
                            "export {}: {}",
                            exp.name,
                            ev.detail.as_deref().unwrap_or("")
                        )
                    ]))
                    .unwrap();
                    let count = sig_limits.get(&key).copied().unwrap_or(0);
                    if count == 0 {
                        violations.push("unprojected unavailable export".to_string());
                    } else {
                        sig_limits.insert(key, count - 1);
                    }
                }
            }
        }
    }
}

fn emit_module_sites(rows: &mut RowWriter, module_sites: &[ModuleObservation]) {
    for site in module_sites {
        let key = json!([site.span.file, site.span.start, site.kind]);
        let target_val = serde_json::to_value(&site.target).unwrap();
        rows.emit("module", key, target_val.clone());
        if site.target.state == archlens_types::ModuleTargetState::Dynamic {
            rows.emit(
                "dynamic",
                json!([site.span, site.kind, target_val]),
                json!(site.text),
            );
        }
    }
}

fn emit_unknown_rows(rows: &mut RowWriter, unknowns: &[Unknown]) -> HashMap<String, usize> {
    let mut unknown_counts = HashMap::new();
    for unknown in unknowns {
        let mut detail = serde_json::to_value(unknown).unwrap();
        if let Some(obj) = detail.as_object_mut() {
            obj.remove("file");
            obj.remove("line");
            obj.remove("kind");
        }
        rows.emit(
            "unknown",
            json!([unknown.file, unknown.line, unknown.kind]),
            detail,
        );
        if unknown.location.is_some() && unknown.reason.is_some() {
            let key = serde_json::to_string(&json!([
                unknown.kind,
                unknown.location,
                unknown.reason,
                unknown.candidates,
                unknown.selected_signature
            ]))
            .unwrap();
            *unknown_counts.entry(key).or_insert(0) += 1;
        }
    }
    unknown_counts
}

fn emit_symbol_sites(
    rows: &mut RowWriter,
    ts_out: &TypeScriptCollectionOutput,
    unknown_counts: &mut HashMap<String, usize>,
    violations: &mut Vec<String>,
) -> HashSet<usize> {
    let compiler_imports: HashSet<&str> = ts_out
        .evidence
        .module_sites
        .iter()
        .filter(|site| {
            site.specifier.as_deref().is_some_and(|specifier| {
                specifier == "typescript" || specifier.starts_with("typescript/")
            })
        })
        .map(|site| site.span.file.as_str())
        .collect();
    let legacy_ends = ts_out
        .symbol_relations
        .iter()
        .any(|relation| relation.evidence.end_line.is_some());

    let mut unresolved_indices = HashSet::new();
    for (idx, item) in ts_out.evidence.symbol_sites.iter().enumerate() {
        let key = json!([item.span.file, item.span.start, item.span.end, item.kind]);
        rows.emit(
            "site",
            key.clone(),
            item.target
                .as_ref()
                .map(|target| serde_json::to_value(target).unwrap())
                .unwrap_or(Value::Null),
        );
        if item.route.is_some() || item.external_package.is_some() {
            rows.emit(
                "route",
                key.clone(),
                json!([item.route, item.external_package]),
            );
        }
        if item.external_package.as_deref() == Some("typescript")
            && (!compiler_imports.contains(item.span.file.as_str())
                || item.selected_signature.as_ref().is_some_and(|signature| {
                    signature.file.starts_with("/__arch_engine_ts7__/lib/")
                        || signature.file.starts_with("bundled:///")
                }))
        {
            violations.push("default-library package attribution".to_string());
        }
        if item.target.is_none()
            && let Some(ref reason) = item.reason
        {
            let is_call = item.kind == "call" || item.kind == "construct";
            let kind_str = if is_call {
                "unresolved-call"
            } else {
                "unresolved-reference"
            };
            let loc = archlens_core::Location::from(&item.span);
            let cands: Option<Vec<archlens_core::Location>> =
                item.candidates.as_ref().map(|candidates| {
                    candidates
                        .iter()
                        .map(archlens_core::Location::from)
                        .collect()
                });
            let sel = item
                .selected_signature
                .as_ref()
                .map(archlens_core::Location::from);
            let key = serde_json::to_string(&json!([kind_str, loc, reason, cands, sel])).unwrap();
            let count = unknown_counts.get(&key).copied().unwrap_or(0);
            if count == 0 {
                violations.push("unprojected unresolved occurrence".to_string());
                continue;
            }
            unknown_counts.insert(key.clone(), count - 1);
            unresolved_indices.insert(idx);
            let legacy_key = if legacy_ends {
                json!([
                    item.span.file,
                    item.span.line,
                    item.span.column,
                    item.span.end_line,
                    item.span.end_column,
                    item.kind
                ])
            } else {
                json!([
                    item.span.file,
                    item.span.line,
                    item.span.column,
                    Value::Null,
                    Value::Null,
                    item.kind
                ])
            };
            let mut expl = serde_json::Map::new();
            expl.insert("reason".to_string(), json!(reason));
            if let Some(ref candidates) = item.candidates {
                expl.insert("candidates".to_string(), json!(candidates));
            }
            if let Some(ref selected_signature) = item.selected_signature {
                expl.insert("selectedSignature".to_string(), json!(selected_signature));
            }
            expl.insert("legacy".to_string(), legacy_key);
            rows.emit("explanation", Value::String(key), Value::Object(expl));
        }
    }
    unresolved_indices
}

fn emit_legacy_rows(rows: &mut RowWriter, relations: &[SymbolRelationFact]) {
    for relation in relations {
        let evidence = &relation.evidence;
        rows.emit(
            "legacy",
            json!([
                evidence.file_path,
                evidence.line,
                evidence.column,
                evidence.end_line,
                evidence.end_column,
                relation.kind
            ]),
            relation
                .target
                .as_ref()
                .map(|target| serde_json::to_value(target).unwrap())
                .unwrap_or(Value::Null),
        );
    }
}

fn emit_diagnostic_rows(rows: &mut RowWriter, diagnostics: &[String]) {
    for diagnostic in diagnostics {
        rows.emit("diagnostic", json!("syntactic"), json!(diagnostic));
    }
}

fn emit_limits(
    rows: &mut RowWriter,
    base_limits: &[EngineLimit],
    execution_limits: &[EngineLimit],
    decision_limits: &[EngineLimit],
) {
    // The reference reads a provider's limits with the extensions' before the boundary limits of the
    // compiler's own list: the imports of declaration files that it did not collect.
    let (boundary, base): (Vec<_>, Vec<_>) = base_limits.iter().partition(|limit| {
        limit.kind == "not-collected" && limit.relation.as_deref() == Some("imports")
    });
    for limit in base
        .into_iter()
        .chain(execution_limits.iter())
        .chain(decision_limits.iter())
        .chain(boundary)
    {
        rows.emit(
            "limit",
            json!(limit.provider),
            serde_json::to_value(limit).unwrap(),
        );
    }
}
