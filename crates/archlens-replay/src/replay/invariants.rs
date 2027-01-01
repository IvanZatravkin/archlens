use std::collections::HashSet;

use archlens_types::ts_types::TypeScriptCollectionOutput;
use serde_json::{Value, json};

use crate::synthetic::ReplayFixtures;

pub(super) fn check_invariants(
    fixtures: &ReplayFixtures,
    ts_out: &TypeScriptCollectionOutput,
    unresolved_indices: &HashSet<usize>,
    violations: &mut Vec<String>,
) -> Value {
    let mut invariant_summary = Value::Null;
    if let Some(inv) = &fixtures.invariants {
        let verified = ts_out.evidence.symbol_sites.iter().find(|site| {
            site.span.file == inv.caller_file
                && site.span.line == inv.caller_line
                && site.kind == "call"
                && site.operand == inv.caller_operand
        });
        let binding = ts_out.evidence.module_sites.iter().any(|site| {
            site.span.file == inv.caller_file
                && site.specifier.as_deref() == Some(inv.specifier.as_str())
                && site.target.state == archlens_types::ModuleTargetState::Internal
                && site.target.file.as_deref() == Some(inv.target_file.as_str())
        });
        let decl = verified.and_then(|site| {
            let target = site.target.as_ref()?;
            ts_out
                .evidence
                .declarations
                .iter()
                .find(|declaration| &declaration.decl_ref == target)
        });
        let exported = ts_out.evidence.declarations.iter().find(|declaration| {
            declaration.decl_ref.file == inv.caller_file
                && declaration.decl_ref.name == inv.export_decl_name
        });
        let export_member_ok = exported.is_some_and(|signature| {
            let member = &inv.export_signature_member;
            signature.signature.contains(member)
                && !signature.signature.contains(&format!("{member}: any"))
                && !signature.signature.contains(&format!("{member}: unknown"))
        });
        if !binding {
            violations.push("workspace member import".to_string());
        }
        if !decl.is_some_and(|declaration| {
            declaration.location.file == inv.target_file
                && declaration.location.line == inv.target_line
        }) {
            violations.push("workspace call declaration".to_string());
        }
        if !export_member_ok {
            violations.push("export member signature".to_string());
        }
        if !verified
            .and_then(|site| site.selected_signature.as_ref())
            .is_some_and(|signature| {
                signature.file == inv.target_file && signature.line == inv.target_line
            })
        {
            violations.push("workspace checker signature".to_string());
        }
        let dyn_idx = ts_out.evidence.symbol_sites.iter().position(|site| {
            site.kind == "call"
                && site.span.file == inv.target_file
                && site.span.line == inv.dynamic_call_line
                && site.operand == inv.dynamic_call_operand
        });
        let dyn_site = dyn_idx.map(|index| &ts_out.evidence.symbol_sites[index]);
        if !dyn_idx.is_some_and(|index| unresolved_indices.contains(&index))
            || !dyn_site
                .is_some_and(|site| site.target.is_none() && site.selected_signature.is_some())
        {
            violations.push("unresolved dynamic call".to_string());
        }
        for candidate in &inv.candidates {
            let present = dyn_site
                .and_then(|site| site.candidates.as_ref())
                .is_some_and(|candidates| {
                    candidates.iter().any(|candidate_site| {
                        candidate_site.file == candidate.file
                            && candidate_site.start == candidate.start
                            && candidate_site.end == candidate.end
                    })
                });
            if !present {
                violations.push(format!(
                    "missing candidate {}:{}",
                    candidate.file, candidate.start
                ));
            }
        }
        if ts_out.symbol_relations.iter().any(|relation| {
            relation.kind == "call"
                && relation.evidence.file_path == inv.target_file
                && relation.evidence.line == inv.dynamic_call_line
                && relation.target.is_some()
        }) {
            violations.push("false dynamic legacy endpoint".to_string());
        }
        invariant_summary = json!({
            "binding": binding,
            "call": decl.map(|declaration| &declaration.location),
            "exportMemberOk": export_member_ok,
        });
    }
    invariant_summary
}
