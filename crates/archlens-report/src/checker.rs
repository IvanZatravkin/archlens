//! Shared state for checking the authored document and its pictures.

use archlens_types::languages::is_secret_env_file;
use std::collections::BTreeSet;

use archlens_core::connectors::model::ConnectorResult;
use indexmap::{IndexMap, IndexSet};

use crate::assignability::{TsAssignabilityCheck, TsAssignabilityOutcome};
use crate::check_host::CheckHost;
use crate::engine_access::{ReportCheckOptions, ReportEngines, ResolvedQueryEntity};
use crate::facts::{Message, ReportFacts};
use crate::port_check::{PortCheckOptions, PortCheckOutput, check_report_contracts};
use crate::ts_assignability::check_scoped_pairs;
use archlens_report_model::changes::line_limit;
use archlens_report_model::doc::{NodeId, Raw, RawMap, ReportDocument, ReportFileError};
use archlens_report_model::js_raw::{js_string, unreadable};
use archlens_report_model::records::{
    ArrowProofModel, FindingLevel, FlowSide, ReportFinding, ReportOmittedLink, ResolvedAnchor,
};

mod anchors;
mod arrows;
mod bindings;
pub(crate) mod keys;
mod markers;
mod pictures;

use keys::{Kind, prop};

// @topic report-claim-checking
#[derive(Clone, Debug, Default)]
pub struct CheckedPictureInfo {
    /// By authored arrow.
    pub arrow_proofs: IndexMap<NodeId, ArrowProofModel>,
    pub omitted_links: Vec<ReportOmittedLink>,
    pub omitted_notes: Vec<String>,
}

// @topic report-claim-checking
#[derive(Clone, Debug, Default)]
pub struct CheckedElement {
    pub anchors: Vec<ResolvedAnchor>,
    pub message: Option<Message>,
}

// @topic report-claim-checking
pub fn source_path_of<F>(
    result: &ConnectorResult<F>,
    facts_source_path: Option<&str>,
) -> Option<String> {
    result
        .checks
        .inputs
        .first()
        .and_then(|input| input.path.clone())
        .or_else(|| facts_source_path.map(str::to_string))
}

/// The state every check writes to.
pub(crate) struct Checker<'a> {
    /// The canonicalised document.
    pub(crate) doc: &'a ReportDocument,
    pub(crate) facts: &'a ReportFacts<'a>,
    options: Option<&'a ReportCheckOptions>,
    pub(crate) engines: &'a dyn ReportEngines,
    single: bool,
    pub(crate) findings: Vec<ReportFinding>,
    pub(crate) fault_findings: BTreeSet<usize>,
    pub(crate) covered: BTreeSet<String>,
    inventory: [Option<BTreeSet<String>>; 2],
    /// The entity of the query anchor resolved last.
    last_query: Option<ResolvedQueryEntity>,
    /// The first error TypeScript would have thrown; it discards every finding.
    pub(crate) thrown: Option<ReportFileError>,
    pub(crate) lanes: Vec<(Option<&'a Raw>, &'a Raw)>,
    pub(crate) lane_anchors: IndexMap<String, Option<ResolvedAnchor>>,
    pictures_by_id: Vec<(Option<&'a Raw>, &'a RawMap)>,
    pub(crate) elements: IndexMap<NodeId, CheckedElement>,
    element_anchors: IndexMap<NodeId, Vec<ResolvedAnchor>>,
    pub(crate) contracts: PortCheckOutput,
    pub(crate) picture_infos: IndexMap<NodeId, CheckedPictureInfo>,
    colliding_box_ids: IndexMap<NodeId, IndexSet<String>>,
}

impl<'a> Checker<'a> {
    pub(crate) fn new(
        doc: &'a ReportDocument,
        facts: &'a ReportFacts<'a>,
        options: Option<&'a ReportCheckOptions>,
        engines: &'a dyn ReportEngines,
    ) -> Self {
        Self {
            doc,
            facts,
            options,
            engines,
            single: doc.root.contains_key("revision"),
            findings: Vec::new(),
            fault_findings: BTreeSet::new(),
            covered: BTreeSet::new(),
            inventory: [None, None],
            last_query: None,
            thrown: None,
            lanes: Vec::new(),
            lane_anchors: IndexMap::new(),
            pictures_by_id: Vec::new(),
            elements: IndexMap::new(),
            element_anchors: IndexMap::new(),
            contracts: PortCheckOutput::default(),
            picture_infos: IndexMap::new(),
            colliding_box_ids: IndexMap::new(),
        }
    }

    fn finding(&mut self, level: FindingLevel, what: &str, message: impl Into<String>) {
        self.findings.push(ReportFinding {
            level,
            what: what.to_string(),
            message: message.into(),
        });
    }

    pub(crate) fn passed(&mut self, what: &str, message: impl Into<String>) {
        self.finding(FindingLevel::Pass, what, message);
    }

    pub(crate) fn failed(&mut self, what: &str, message: impl Into<String>) {
        self.finding(FindingLevel::Fail, what, message);
    }

    fn warned(&mut self, what: &str, message: impl Into<String>) {
        self.finding(FindingLevel::Warn, what, message);
    }

    fn unknown(&mut self, what: &str, message: impl Into<String>) {
        self.finding(FindingLevel::Unknown, what, message);
    }

    fn faulted(&mut self, what: &str, message: impl Into<String>) {
        self.fault_findings.insert(self.findings.len());
        self.failed(what, message);
    }

    fn throw(&mut self, error: ReportFileError) {
        self.thrown.get_or_insert(error);
    }

    /// The value, or `None` after recording what TypeScript would have thrown.
    fn caught<T>(&mut self, result: Result<T, ReportFileError>) -> Option<T> {
        result.map_err(|error| self.throw(error)).ok()
    }

    pub(crate) fn has_failure(&self, matching: impl Fn(&str) -> bool) -> bool {
        self.findings
            .iter()
            .any(|f| f.level == FindingLevel::Fail && matching(&f.what))
    }

    /// `lanes.get(id)`: the last lane authored with that id.
    fn lane(&self, id: Option<&Raw>) -> Option<&'a Raw> {
        keys::lookup(&self.lanes, id).copied()
    }

    /// `lanes.get(id)?.context`.
    fn lane_context(&self, id: Option<&Raw>) -> Option<&'a Raw> {
        prop(self.lane(id)?, "context")
    }

    fn check_terms(&mut self) -> Result<(), ReportFileError> {
        let terms = keys::iterable(self.doc.root.get("terms"))?;
        for term in &terms {
            if *term == Raw::Null {
                return Err(unreadable(Some(term), "term"));
            }
            let what = format!("term {}", js_string(prop(term, "term")));
            self.keys(Kind::Term, Some(term), &what);
            self.captions_of(Kind::Term, Some(term), Some("head"), &what);
        }
        Ok(())
    }

    fn check_types(&mut self) {
        let Some(types) = self.doc.root.get("types") else {
            return;
        };
        let Some(types) = types.as_map() else {
            self.failed("types", "types must be a mapping");
            return;
        };
        const KINDS: [&str; 5] = ["ts", "wgsl", "rust", "message", "authored"];
        for (id, spec) in types.iter() {
            if spec.as_map().is_none() {
                continue;
            }
            let what = format!("type {id}");
            self.keys(Kind::Type, Some(spec), &what);
            self.captions_of(Kind::Type, Some(spec), Some("head"), &what);
            if let Some(kind) = prop(spec, "kind") {
                let kind = js_string(Some(kind));
                if !KINDS.contains(&kind.as_str()) {
                    let message = format!("kind must be one of {} (got {kind})", KINDS.join(", "));
                    self.failed(&what, message);
                }
            }
            if prop(spec, "anchors").is_some_and(|a| a.as_list().is_none()) {
                self.failed(&what, "anchors must be an array");
            }
        }
    }

    /// The engines the contract checks use: each picture's side, and each type anchor's.
    fn contract_engines(&self) -> crate::engine_access::SideEngines {
        let mut out = crate::engine_access::SideEngines::default();
        let mut open = |side: Option<&Raw>| match side.and_then(Raw::as_str) {
            Some("base") if out.base.is_none() => {
                out.base = self.engines.engine_for(FlowSide::Base)
            }
            Some("head") if out.head.is_none() => {
                out.head = self.engines.engine_for(FlowSide::Head)
            }
            _ => {}
        };
        for picture in self.pictures() {
            open(picture.get("side"));
        }
        if let Some(types) = self.doc.root.get("types").and_then(Raw::as_map) {
            for (_, spec) in types.iter() {
                let Some(spec) = spec.as_map() else { continue };
                let single = spec.get("anchor").filter(|a| a.truthy());
                let listed = spec.get("anchors").and_then(Raw::as_list);
                let listed = listed.into_iter().flat_map(|list| &list.items);
                let head = Raw::Str("head".to_string());
                for anchor in single.into_iter().chain(listed) {
                    let Some(anchor) = anchor.as_map() else {
                        continue;
                    };
                    let side = anchor.get("at").filter(|at| **at != Raw::Null);
                    open(side.or(self.single.then_some(&head)));
                }
            }
        }
        out
    }

    fn pictures(&self) -> Vec<&'a RawMap> {
        // Canonicalisation leaves every picture a mapping.
        let list = self.doc.root.get("pictures").and_then(Raw::as_list);
        list.map_or_else(Vec::new, |list| {
            list.items.iter().filter_map(Raw::as_map).collect()
        })
    }

    fn check_contracts(&mut self) -> Result<(), ReportFileError> {
        let engines = self.contract_engines();
        let doc = self.doc;
        let facts = self.facts;
        let anchors = self.element_anchors.clone();
        let out = check_report_contracts(
            doc,
            facts,
            PortCheckOptions {
                engines,
                anchors,
                host: Some(self),
            },
        )?;
        for anchor in out.anchors.values().flatten() {
            self.cover(anchor);
        }
        self.contracts = out;
        Ok(())
    }

    /// Counts the file an anchor points into as explained, under its head name.
    pub(crate) fn cover(&mut self, anchor: &ResolvedAnchor) {
        let renamed = match anchor.side {
            FlowSide::Head => None,
            FlowSide::Base => self.facts.by_base.get(&anchor.file),
        };
        let file = renamed.map_or(&anchor.file, |&i| &self.facts.changed[i].file);
        self.covered.insert(file.clone());
    }

    fn check_also(&mut self) {
        let Some(also) = self.doc.root.get("also") else {
            return;
        };
        let Some(also) = also.as_map() else {
            self.failed("also", "also must be a mapping of <file>: <summary>");
            return;
        };
        for (file, summary) in also.iter() {
            let what = format!("also {file}");
            let in_head = self.facts.by_head.contains_key(file);
            if summary.as_str().is_none() {
                self.failed(&what, "also summary must be a string");
            } else if !in_head && !self.facts.by_base.contains_key(file) {
                self.failed(&what, "not a changed file");
            } else {
                let side = if in_head { "head" } else { "base" };
                self.check_caption_refs(Some(summary), Some(side), &what);
                if self.covered.contains(file) {
                    self.warned(
                        &what,
                        "has an anchored element; it will not appear in the also-changed line",
                    );
                }
            }
        }
    }

    /// Warns about files whose changes are not read, and returns those no element anchors.
    pub(crate) fn check_uncovered(&mut self) -> Vec<String> {
        let changed = &self.facts.changed;
        let excluded: Vec<&str> = changed
            .iter()
            .filter(|c| c.excluded == Some(true) && !is_secret_env_file(&c.file))
            .map(|c| c.file.as_str())
            .collect();
        if !excluded.is_empty() {
            let plural = if excluded.len() == 1 { "" } else { "s" };
            let message = format!(
                "{} changed file{plural} excluded by config: {}",
                excluded.len(),
                excluded.join(", ")
            );
            self.warned("files", message);
        }
        for c in changed {
            if c.binary == Some(true) || (c.excluded == Some(true) && !is_secret_env_file(&c.file))
            {
                continue;
            }
            if let Some(limit) = line_limit(Some(c)) {
                self.warned(&format!("file {}", c.file), limit);
            }
        }
        let uncovered: Vec<String> = changed
            .iter()
            .filter(|c| !self.covered.contains(&c.file))
            .map(|c| c.file.clone())
            .collect();
        self.passed(
            "also",
            format!(
                "{} changed files without an anchored element go to the also-changed line",
                uncovered.len()
            ),
        );
        uncovered
    }

    /// Everything after the binding, in the order the findings are reported.
    pub(crate) fn check_document(
        &mut self,
        endpoint_problems: Vec<(String, String)>,
        section_key: fn(&str) -> bool,
        check_sections: impl FnOnce(&mut Self) -> Result<(), ReportFileError>,
    ) -> Result<(), ReportFileError> {
        let root = &self.doc.root;
        let report = Kind::Report(section_key);
        self.keys_map(report, root, "report");
        self.check_lanes()?;
        self.captions_of_map(report, root, Some("head"), "report");
        self.check_terms()?;
        self.pictures_by_id = self
            .pictures()
            .into_iter()
            .map(|p| (p.get("id"), p))
            .collect();
        self.check_types();
        for (what, message) in endpoint_problems {
            self.failed(&what, message);
        }
        for picture in self.pictures() {
            self.check_picture(picture)?;
        }
        self.check_contracts()?;
        check_sections(self)?;
        if self.options.and_then(|o| o.strict) == Some(true) {
            self.apply_strict();
        }
        self.check_also();
        Ok(())
    }
}

impl CheckHost for Checker<'_> {
    fn fail(&mut self, what: &str, message: &str) {
        self.failed(what, message);
    }

    fn warn(&mut self, what: &str, message: &str) {
        self.warned(what, message);
    }

    fn pass(&mut self, what: &str, message: &str) {
        self.passed(what, message);
    }

    fn fault(&mut self, what: &str, message: &str) {
        self.faulted(what, message);
    }

    fn caption_refs(&mut self, text: Option<&Raw>, side: FlowSide, what: &str) {
        self.check_caption_refs(text, Some(side.as_str()), what);
    }

    fn resolve_anchor(&mut self, anchor: Option<&Raw>, what: &str) -> Option<ResolvedAnchor> {
        self.resolve(anchor, what)
    }

    fn check_ts_pairs(
        &mut self,
        side: FlowSide,
        checks: &[TsAssignabilityCheck],
    ) -> Option<Vec<TsAssignabilityOutcome>> {
        Some(check_scoped_pairs(&self.engines.query_for(side), checks))
    }
}
