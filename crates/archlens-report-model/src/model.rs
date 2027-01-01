//! The assembled report and public types for its records and sections.

use crate::doc::Raw;
pub use crate::records::*;
pub use crate::sections::{Placement, Section, Sections, models::*};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

// @topic report-claim-checking
/// The serializable, resolved report: presenters read only this, never the bundle or files.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportModel {
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lead: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub base_revision: String,
    pub head_revision: String,
    /// Present only when the authored fingerprint matched the checked bundle.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
    /// Set for a single-revision report: diffs are not shown.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
    /// The authored terms as written: a number stays a number.
    #[serde(deserialize_with = "deserialize_raws")]
    pub terms: Vec<Raw>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub types: Vec<ReportTypeModel>,
    pub lanes: Vec<ReportLane>,
    pub pictures: Vec<ReportPicture>,
    #[serde(flatten)]
    pub sections: Sections,
    pub panels: Vec<ReportPanel>,
    pub also: Vec<UncoveredFile>,
    pub changed_files: Vec<ChangedFile>,
    pub sources: ReportSources,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_faults: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub strict: Option<bool>,
}

// @topic report-claim-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct StrictArrowCounts {
    pub verified: usize,
    pub syntactic: IndexMap<SyntacticLanguage, usize>,
}

// @topic report-claim-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportResult {
    pub findings: Vec<ReportFinding>,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<ReportModel>,
    /// Present on strict checks, including failing ones that withhold `model`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub strict_arrow_counts: Option<StrictArrowCounts>,
}
