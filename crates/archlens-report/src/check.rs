//! Port of `src/report/check.ts`. Maps that TypeScript keys by authored object are keyed by its
//! `NodeId`; a fault finding is named by its index in `findings`.

use std::collections::BTreeSet;

use indexmap::IndexMap;

pub use crate::check_host::CheckHost;
use crate::checker::Checker;
pub use crate::checker::{CheckedElement, CheckedPictureInfo, source_path_of};
use crate::contract_proof::canonicalize_arrow_endpoints;
use crate::engine_anchor::{ReportCheckOptions, with_report_engines};
use crate::facts::ReportFacts;
use crate::port_check::BoxPorts;
use crate::sections::CheckedSections;
use archlens_report_model::doc::{NodeId, ReportDocument, ReportFileError};
use archlens_report_model::records::{ReportFinding, ReportTypeModel, ResolvedAnchor};
use archlens_report_model::sections::Section;

#[cfg(test)]
mod tests;

// @topic report-claim-checking
pub struct CheckState {
    /// The endpoint-canonicalised document the maps are keyed against.
    pub doc: ReportDocument,
    pub findings: Vec<ReportFinding>,
    pub fault_findings: BTreeSet<usize>,
    pub lanes: IndexMap<String, Option<ResolvedAnchor>>,
    pub elements: IndexMap<NodeId, CheckedElement>,
    pub types: Vec<ReportTypeModel>,
    pub box_ports: IndexMap<NodeId, BoxPorts>,
    pub contract_anchors: IndexMap<NodeId, Vec<ResolvedAnchor>>,
    pub pictures: IndexMap<NodeId, CheckedPictureInfo>,
    pub(crate) sections: CheckedSections,
    pub uncovered: Vec<String>,
}

// @topic report-claim-checking
pub fn check_report(
    doc: &ReportDocument,
    facts: &ReportFacts<'_>,
    options: Option<&ReportCheckOptions>,
) -> Result<CheckState, ReportFileError> {
    let (doc, problems) = canonicalize_arrow_endpoints(doc)?;
    let problems: Vec<(String, String)> =
        problems.into_iter().map(|p| (p.what, p.message)).collect();
    let checked = with_report_engines(&doc, facts.data, options, |engines| {
        let mut checker = Checker::new(&doc, facts, options, engines);
        let mut sections = CheckedSections::default();
        let mut uncovered = Vec::new();
        if checker.check_binding() {
            let result = checker.check_document(problems, Section::has_key, |checker| {
                // Rank zero supplies the evidence consumed by arrow checks.
                crate::sections::check(Section::CHECK[0], &mut sections, checker)?;
                checker.check_arrows(|side| sections.arrow_evidence(&doc.root, side))?;
                for &section in &Section::CHECK[1..] {
                    crate::sections::check(section, &mut sections, checker)?;
                }
                Ok(())
            });
            // What a callback recorded was thrown before anything this returned.
            if let Some(error) = checker.thrown.take() {
                return Err(error);
            }
            result?;
            uncovered = checker.check_uncovered();
        }
        Ok((
            checker.findings,
            checker.fault_findings,
            checker.lane_anchors,
            checker.elements,
            checker.contracts,
            checker.picture_infos,
            sections,
            uncovered,
        ))
    })?;
    let (findings, fault_findings, lanes, elements, contracts, pictures, sections, uncovered) =
        checked;
    Ok(CheckState {
        doc,
        findings,
        fault_findings,
        lanes,
        elements,
        types: contracts.types,
        box_ports: contracts.box_ports,
        contract_anchors: contracts.anchors,
        pictures,
        sections,
        uncovered,
    })
}
