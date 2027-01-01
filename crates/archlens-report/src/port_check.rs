//! Port of `src/report/port-check.ts`. Maps that TypeScript keys by authored object are keyed by
//! its `NodeId`.
//!
//! This file holds the check's state, what every rule shares, and the order of the two passes:
//! declared types, then each picture's box ports and port-to-port arrows.

use std::rc::Rc;

use indexmap::IndexMap;

use crate::check_host::CheckHost;
use crate::contract_proof::{SignatureArity, WgslSlotInfo, parse_signature_arity};
use crate::engine_access::SideEngines;
use crate::facts::ReportFacts;
use crate::port_types::types_match_semantically;
use archlens_report_model::doc::{NodeId, Raw, ReportDocument, ReportFileError};
use archlens_report_model::js_raw::{js_string, not_a_function, unreadable};
use archlens_report_model::records::{
    ArrowProofLevel, ArrowTypeCheck, FindingLevel, FlowSide, PortModel, PortProofLevel,
    ReportFinding, ReportTypeModel, ResolvedAnchor,
};

mod anchor;
mod arrows;
mod pairs;
mod port;
mod port_ts;
mod port_wgsl;
mod sides;
mod signature;
mod types;

#[cfg(test)]
mod tests;

// @topic report-claim-checking
pub struct PortCheckOptions<'h> {
    pub engines: SideEngines,
    /// Anchors the caller already resolved, by authored map.
    pub anchors: IndexMap<NodeId, Vec<ResolvedAnchor>>,
    /// The caller's anchor resolver, TypeScript pair checker and findings. Without one, the
    /// check keeps its findings in the output and resolves anchors itself.
    pub host: Option<&'h mut dyn CheckHost>,
}

// @topic report-claim-checking
#[derive(Clone, Debug, Default)]
pub struct BoxPorts {
    pub inputs: Vec<PortModel>,
    pub outputs: Vec<PortModel>,
}

// @topic report-claim-checking
#[derive(Clone, Debug)]
pub struct ArrowWiring {
    pub proof: ArrowProofLevel,
    pub proof_detail: String,
    pub type_check: Option<ArrowTypeCheck>,
    pub message_id: Option<String>,
}

// @topic report-claim-checking
#[derive(Debug, Default)]
pub struct PortCheckOutput {
    pub types: Vec<ReportTypeModel>,
    /// By authored box.
    pub box_ports: IndexMap<NodeId, BoxPorts>,
    /// By authored arrow.
    pub arrow_wiring: IndexMap<NodeId, ArrowWiring>,
    /// By the authored port map (TypeScript keys this by the port model).
    pub resolved_slots: IndexMap<NodeId, WgslSlotInfo>,
    pub anchors: IndexMap<NodeId, Vec<ResolvedAnchor>>,
    pub findings: Vec<ReportFinding>,
}

struct Checker<'c, 'd, 'h> {
    doc: &'c ReportDocument,
    facts: &'c ReportFacts<'d>,
    options: PortCheckOptions<'h>,
    findings: Vec<ReportFinding>,
    anchors: IndexMap<NodeId, Vec<ResolvedAnchor>>,
    wgsl: IndexMap<FlowSide, Rc<sides::WgslSide>>,
    rust: IndexMap<FlowSide, Rc<sides::RustSide>>,
    ts: sides::TsIndex<'c>,
    type_models: Vec<ReportTypeModel>,
    /// By type id, where its definition was found on each side.
    type_sources: IndexMap<String, IndexMap<FlowSide, sides::TypeSource>>,
    resolved_slot_by_spec: IndexMap<NodeId, WgslSlotInfo>,
}

// @topic report-claim-checking
pub fn check_report_contracts(
    doc: &ReportDocument,
    facts: &ReportFacts<'_>,
    options: PortCheckOptions<'_>,
) -> Result<PortCheckOutput, ReportFileError> {
    let mut checker = Checker {
        doc,
        facts,
        options,
        findings: Vec::new(),
        anchors: IndexMap::new(),
        wgsl: IndexMap::new(),
        rust: IndexMap::new(),
        ts: sides::TsIndex::new(&facts.data.review),
        type_models: Vec::new(),
        type_sources: IndexMap::new(),
        resolved_slot_by_spec: IndexMap::new(),
    };
    checker.check_types()?;
    let (box_ports, arrow_wiring, resolved_slots) = checker.check_pictures()?;
    Ok(PortCheckOutput {
        types: checker.type_models,
        box_ports,
        arrow_wiring,
        resolved_slots,
        anchors: checker.anchors,
        findings: checker.findings,
    })
}

struct Compared {
    proof: PortProofLevel,
    detail: String,
    /// The authored text differs from the derived one, so both are shown.
    diverged: bool,
}

/// TypeScript's `STRUCTURAL_CONTRACT_MSG_RE`: contract failures that are not faults.
fn is_structural(message: &str) -> bool {
    [
        "must be a mapping",
        "is not a declared picture",
        "requires a nonempty name",
    ]
    .iter()
    .any(|part| message.contains(part))
        || message.starts_with("duplicate input port id ")
        || message.starts_with("duplicate output port id ")
}

impl Checker<'_, '_, '_> {
    fn emit(&mut self, level: FindingLevel, what: &str, message: &str) {
        self.findings.push(ReportFinding {
            level,
            what: what.to_string(),
            message: message.to_string(),
        });
        if let Some(host) = self.options.host.as_deref_mut() {
            match level {
                // only a badly formed report suppresses the preview of faults
                FindingLevel::Fail if is_structural(message) => host.fail(what, message),
                FindingLevel::Fail => host.fault(what, message),
                FindingLevel::Warn => host.warn(what, message),
                _ => host.pass(what, message),
            }
        }
    }

    fn fail(&mut self, what: &str, message: &str) {
        self.emit(FindingLevel::Fail, what, message);
    }

    fn warn(&mut self, what: &str, message: &str) {
        self.emit(FindingLevel::Warn, what, message);
    }

    fn pass(&mut self, what: &str, message: &str) {
        self.emit(FindingLevel::Pass, what, message);
    }

    fn compare_authored_vs_derived(
        &mut self,
        what: &str,
        authored: Option<&Raw>,
        derived: &str,
        verified_proof: PortProofLevel,
        verified_detail: String,
    ) -> Result<Compared, ReportFileError> {
        let verified = Compared {
            proof: verified_proof,
            detail: verified_detail,
            diverged: false,
        };
        let authored = match authored {
            None => return Ok(verified),
            Some(Raw::Str(authored)) => authored,
            Some(other) => return Err(not_signature_text(other)),
        };
        if let Some((authored_arity, derived_arity)) = arities_contradict(authored, derived) {
            let message = format!(
                "parameter arity {} contradicts derived signature arity {} ({derived})",
                format_arity_range(authored_arity),
                format_arity_range(derived_arity)
            );
            self.fail(what, &message);
            return Ok(Compared {
                proof: PortProofLevel::Fault,
                detail: message,
                diverged: false,
            });
        }
        if !types_match_semantically(authored, derived) {
            let detail = "authored type text differs from derived signature; both shown";
            self.warn(
                what,
                &format!("{detail} (authored: {authored}; derived: {derived})"),
            );
            return Ok(Compared {
                proof: PortProofLevel::NotChecked,
                detail: detail.to_string(),
                diverged: true,
            });
        }
        Ok(verified)
    }
}

/// The TypeError the signature scanners raise on an authored type that is not text.
fn not_signature_text(value: &Raw) -> ReportFileError {
    match value {
        Raw::Null => unreadable(Some(value), "length"),
        Raw::List(_) => ReportFileError("sig.slice(...).trim is not a function".into()),
        value if !value.truthy() => not_a_function(Some(value), "sig", "trim"),
        value => not_a_function(Some(value), "sig", "slice"),
    }
}

/// `typesMatchSemantically` of two types as authored. What is not text normalizes to nothing (a
/// list to its items), so it matches only its like and otherwise raises the scanners' TypeError.
fn types_match_raw(a: &Raw, b: &Raw) -> Result<bool, ReportFileError> {
    if let Some(absent) = [a, b].into_iter().find(|value| **value == Raw::Null) {
        return Err(unreadable(Some(absent), "length"));
    }
    let body = |value: &Raw| match value {
        Raw::Str(text) => text.clone(),
        Raw::List(list) => list
            .items
            .iter()
            .map(|item| js_string(Some(item)))
            .collect(),
        _ => String::new(),
    };
    let matched = types_match_semantically(&body(a), &body(b));
    if !matched && (a.as_str().is_none() || b.as_str().is_none()) {
        return Err(ReportFileError("sig.trim is not a function".into()));
    }
    Ok(matched)
}

/// The authored and the derived arity, when no argument count satisfies both.
fn arities_contradict(authored: &str, derived: &str) -> Option<(SignatureArity, SignatureArity)> {
    if authored.is_empty() || derived.is_empty() {
        return None;
    }
    let derived = parse_signature_arity(derived)?;
    let authored = parse_signature_arity(authored)?;
    (authored.max < derived.min || authored.min > derived.max).then_some((authored, derived))
}

fn format_arity_range(arity: SignatureArity) -> String {
    if arity.max == u32::MAX {
        format!("{}+", arity.min)
    } else if arity.min == arity.max {
        arity.min.to_string()
    } else {
        format!("{}..{}", arity.min, arity.max)
    }
}

/// An authored value as a model or message string; null is shown as absent.
fn text(value: Option<&Raw>) -> Option<String> {
    match value {
        None | Some(Raw::Null) => None,
        value => Some(js_string(value)),
    }
}

/// A property of a value that may not be a mapping.
fn prop<'a>(value: &'a Raw, key: &str) -> Option<&'a Raw> {
    value.as_map().and_then(|map| map.get(key))
}

fn truthy(value: Option<&Raw>) -> bool {
    value.is_some_and(Raw::truthy)
}
