//! The resolved report, mirroring `src/report/model.ts` from `Hunk` down. The authored document is
//! the raw tree in [`crate::doc`].
//!
//! Serialized values equal `JSON.stringify` of the TypeScript ones: absent, never null, for
//! `undefined`. To print JSON text, pass `serde_json::to_value` through
//! `archlens_core::js::json_stringify`; serde_json alone writes `1.0` where JavaScript writes `1`.

mod panels;
mod ports;
mod proofs;

pub use panels::{
    AccessDirection, BundleItem, CallShapeRule, CheckedAccessInfo, CheckedCoalesce, ElementKind,
    FeedbackItem, FrameCheckState, FrameCoalesces, FrameHazard, FrameHazardKind, FramePanelRole,
    FrameScope, FrameStepMeasurement, Movement, PanelBundle, PanelKind, PanelMarker, PanelMessage,
    ReportElement, ReportFramePanelInfo, ReportPanel, ReportTimingPanelInfo, TimingPanelKind,
    TimingStatus, TimingUnit,
};
pub use ports::{
    PortDirection, PortFeedback, PortModel, PortWiring, ReportTypeModel, ResolvedPortTypeDef,
    feedback_label,
};
pub use proofs::{
    ArrowEndpointCheck, ArrowEndpointEvidence, ArrowFlowCheck, ArrowProofModel, ArrowTypeCheck,
    ChannelCorroboration, FileLine, PortBundleSummary, ReportOmittedLink, ReportProofSummary,
};

use crate::doc::{Raw, RawList, RawMap};
use indexmap::IndexMap;
use serde::{Deserialize, Deserializer, Serialize, Serializer};

pub use archlens_core::FlowSide;
pub use archlens_types::languages::SyntacticLanguage;

/// A TypeScript string union.
macro_rules! string_union {
    ($(#[$meta:meta])* $name:ident { $($variant:ident = $text:literal),+ $(,)? }) => {
        $(#[$meta])*
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
        pub enum $name {
            $(#[serde(rename = $text)] $variant),+
        }

        impl $name {
            pub const ALL: &'static [$name] = &[$($name::$variant),+];

            pub fn as_str(self) -> &'static str {
                match self {
                    $($name::$variant => $text),+
                }
            }

            /// The member spelled `text`, if there is one.
            pub fn from_name(text: &str) -> Option<Self> {
                Self::ALL.iter().copied().find(|member| member.as_str() == text)
            }
        }
    };
}
pub(crate) use string_union;

pub const REPORT_FORMAT: &str = "archlens-report/1";
/// Written by the page under every lane without a context.
pub const NOT_ANALYSED: &str = "anchored, not analysed";

string_union!(Marker { Added = "added", Modified = "modified", Moved = "moved" });
string_union!(ArrowKind {
    Call = "call",
    Return = "return",
    Message = "message",
    Transfer = "transfer",
    Gpu = "gpu",
    Render = "render",
    Channel = "channel",
});
string_union!(ProofLevel {
    CallShape = "call-shape",
    Consistency = "consistency",
    Measured = "measured",
    Authored = "authored",
    VerifiedTs = "verified-ts",
    VerifiedMessage = "verified-message",
    IrWgsl = "ir-wgsl",
    SyntacticRust = "syntactic-rust",
    SyntacticPython = "syntactic-python",
    NotChecked = "not-checked",
    Fault = "fault",
});

/// Subsets of [`ProofLevel`] that TypeScript narrows by type only.
pub type SyntacticProofLevel = ProofLevel;
pub type FrameProofLevel = ProofLevel;
pub type PortProofLevel = ProofLevel;
pub type ArrowProofLevel = ProofLevel;

pub const SYNTACTIC_PROOF_LEVELS: &[ProofLevel] =
    &[ProofLevel::SyntacticRust, ProofLevel::SyntacticPython];
pub const FRAME_PROOF_LEVELS: &[ProofLevel] = &[
    ProofLevel::CallShape,
    ProofLevel::Consistency,
    ProofLevel::Measured,
    ProofLevel::Authored,
];
pub const VISIBLE_WIRE_PROOF_TAGS: &[ProofLevel] = &[
    ProofLevel::SyntacticRust,
    ProofLevel::SyntacticPython,
    ProofLevel::NotChecked,
    ProofLevel::Authored,
    ProofLevel::Fault,
];

// @topic report-claim-checking
pub fn syntactic_proof_for(language: SyntacticLanguage) -> SyntacticProofLevel {
    match language {
        SyntacticLanguage::Rust => ProofLevel::SyntacticRust,
        SyntacticLanguage::Python => ProofLevel::SyntacticPython,
    }
}

// @topic report-claim-checking
pub fn syntactic_language_of(level: ProofLevel) -> Option<SyntacticLanguage> {
    match level {
        ProofLevel::SyntacticRust => Some(SyntacticLanguage::Rust),
        ProofLevel::SyntacticPython => Some(SyntacticLanguage::Python),
        _ => None,
    }
}

// @topic report-claim-checking
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ProofDisplayMeta {
    pub label: &'static str,
    pub short_tag: &'static str,
    pub pill_class: &'static str,
}

// @topic report-claim-checking
/// A detail to print beside its proof label, without the copy of that label it opens with.
pub fn beside_label(level: ProofLevel, detail: &str) -> &str {
    detail
        .strip_prefix(proof_display(level).label)
        .and_then(|rest| rest.strip_prefix(": "))
        .unwrap_or(detail)
}

/// `PROOF_DISPLAY[level]`.
pub fn proof_display(level: ProofLevel) -> ProofDisplayMeta {
    static NAGA_LABEL: std::sync::LazyLock<String> =
        std::sync::LazyLock::new(|| format!("Naga IR {}", archlens_types::NAGA_VERSION));
    let (label, short_tag, pill_class) = match level {
        ProofLevel::VerifiedTs => ("verified (TypeScript)", "verified-ts", "proof-verified"),
        ProofLevel::VerifiedMessage => ("verified (message)", "message", "proof-verified"),
        ProofLevel::IrWgsl => (NAGA_LABEL.as_str(), "ir-wgsl", "proof-verified"),
        ProofLevel::SyntacticRust => ("syntactic (Rust)", "syntactic", "proof-syntactic"),
        ProofLevel::SyntacticPython => ("syntactic (Python)", "syntactic", "proof-syntactic"),
        ProofLevel::CallShape => ("call-shape", "call-shape", "frame-call-shape"),
        ProofLevel::Consistency => ("YAML consistency", "consistency", "frame-consistency"),
        ProofLevel::Measured => ("measured", "measured", "frame-measured"),
        ProofLevel::Authored => ("authored", "authored", "proof-authored"),
        ProofLevel::NotChecked => ("not checked", "not checked", "proof-unchecked"),
        ProofLevel::Fault => ("fault", "fault", "proof-fault"),
    };
    ProofDisplayMeta {
        label,
        short_tag,
        pill_class,
    }
}

string_union!(ContractTypeKind {
    Ts = "ts",
    Wgsl = "wgsl",
    Rust = "rust",
    Message = "message",
    Authored = "authored",
});

// @topic line-diffing
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Hunk {
    /// `git diff -U0` range: start, count; a zero count starts at the line before the change.
    pub old: [u32; 2],
    pub new: [u32; 2],
    pub added: Vec<u32>,
    pub deleted: Vec<u32>,
}

string_union!(ChangeStatus { Added = "added", Removed = "removed", Modified = "modified" });

// @topic line-diffing
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangedFile {
    pub file: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_path: Option<String>,
    pub status: ChangeStatus,
    pub hunks: Vec<Hunk>,
    /// `+added −deleted`, or the net line-count change when the lines are not computable.
    pub stat: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uncaptured: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binary: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub excluded: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub coarse: Option<bool>,
    /// Changed lines with three lines of context, one section per nearby group of hunks.
    pub sections: Vec<Vec<CodeRow>>,
}

string_union!(FindingLevel { Pass = "pass", Fail = "fail", Warn = "warn", Unknown = "unknown" });

// @topic report-claim-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ReportFinding {
    pub level: FindingLevel,
    pub what: String,
    pub message: String,
}

// @topic anchor-resolution
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedAnchor {
    pub side: FlowSide,
    pub file: String,
    pub line: u32,
    pub end_line: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symbol: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quote: Option<String>,
}

string_union!(RowKind { Add = "add", Del = "del", Ctx = "ctx" });

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CodeRow {
    pub kind: RowKind,
    pub side: FlowSide,
    pub line: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub focus: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeSnippet {
    pub side: FlowSide,
    pub file: String,
    pub line: u32,
    pub end_line: u32,
    pub rows: Vec<CodeRow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quote: Option<String>,
    /// Head-side path of a changed file, for the full-diff link.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diff_file: Option<String>,
    /// Set when the file has no line-level evidence; no row is then marked as changed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ExploreCaller {
    pub from: String,
    pub via: String,
    pub contexts: Vec<String>,
    pub snippet: CodeSnippet,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExploreItem {
    pub side: FlowSide,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub procedure_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub procedure_name: Option<String>,
    pub snippet: CodeSnippet,
    pub callers_total: usize,
    pub callers: Vec<ExploreCaller>,
}

string_union!(
    /// `RevisionCheckStatus | 'missing-input'`.
    InputRevisionStatus {
        Matched = "matched",
        Mismatch = "mismatch",
        Unchecked = "unchecked",
        Missing = "missing",
        MissingInput = "missing-input",
    }
);

/// `boolean | 'auto'`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BundleMode {
    Flag(bool),
    Auto,
}

/// A boolean or one fixed word.
macro_rules! bool_or_word {
    ($name:ident, $flag:ident, $variant:ident, $word:literal) => {
        impl Serialize for $name {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                match self {
                    Self::$flag(value) => serializer.serialize_bool(*value),
                    Self::$variant => serializer.serialize_str($word),
                }
            }
        }

        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
                match serde_json::Value::deserialize(deserializer)? {
                    serde_json::Value::Bool(value) => Ok(Self::$flag(value)),
                    serde_json::Value::String(word) if word == $word => Ok(Self::$variant),
                    other => Err(serde::de::Error::custom(format!(
                        "expected a boolean or \"{}\", found {other}",
                        $word
                    ))),
                }
            }
        }
    };
}

pub(crate) use bool_or_word;
bool_or_word!(BundleMode, Flag, Auto, "auto");

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportLane {
    pub id: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub caption: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub panel_id: Option<String>,
}

string_union!(PictureLevel { Overview = "overview", Detail = "detail" });

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportPicture {
    pub id: String,
    pub side: FlowSide,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub level: Option<PictureLevel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub overview: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bundle: Option<BundleMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub empty: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lane_empty: Option<IndexMap<String, String>>,
    pub elements: Vec<ReportElement>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub bundles: Vec<PortBundleSummary>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub omitted_links: Vec<ReportOmittedLink>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub omitted_notes: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct UncoveredFile {
    pub file: String,
    pub stat: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub caption: Option<String>,
}

/// Captured texts of every file a snippet or diff row shows.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ReportSources {
    pub base: IndexMap<String, String>,
    pub head: IndexMap<String, String>,
}

impl ReportSources {
    pub fn side(&self, side: FlowSide) -> &IndexMap<String, String> {
        match side {
            FlowSide::Base => &self.base,
            FlowSide::Head => &self.head,
        }
    }
}

/// Authored values read back from a serialized model. Nothing keys them by identity, so every
/// list and map has the same [`crate::doc::NodeId`].
pub(crate) fn deserialize_raws<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<Raw>, D::Error> {
    fn raw(value: serde_json::Value) -> Raw {
        match value {
            serde_json::Value::Null => Raw::Null,
            serde_json::Value::Bool(value) => Raw::Bool(value),
            serde_json::Value::Number(value) => Raw::Num(value.as_f64().unwrap_or(f64::NAN)),
            serde_json::Value::String(value) => Raw::Str(value),
            serde_json::Value::Array(items) => Raw::List(RawList {
                id: 0,
                items: items.into_iter().map(raw).collect(),
            }),
            serde_json::Value::Object(map) => Raw::Map(RawMap::new(
                0,
                map.into_iter().map(|(key, value)| (key, raw(value))),
            )),
        }
    }
    let values = Vec::<serde_json::Value>::deserialize(deserializer)?;
    Ok(values.into_iter().map(raw).collect())
}

pub(crate) fn deserialize_required_raw<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Raw, D::Error> {
    deserialize_raw(deserializer)?.ok_or_else(|| serde::de::Error::custom("missing value"))
}

/// One authored value that is present, null included.
pub(crate) fn deserialize_raw<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Raw>, D::Error> {
    let value = serde_json::Value::deserialize(deserializer)?;
    let mut list = deserialize_raws(serde_json::Value::Array(vec![value]))
        .map_err(serde::de::Error::custom)?;
    Ok(list.pop())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_round_trip_keeps_field_order_and_omits_absent_fields() {
        let json = concat!(
            r#"{"side":"head","file":"a.ts","line":1,"endLine":2,"#,
            r#""rows":[{"kind":"add","side":"head","line":1}],"diffFile":"a.ts"}"#,
        );
        let snippet: CodeSnippet = serde_json::from_str(json).expect("reads");
        assert_eq!(serde_json::to_string(&snippet).expect("writes"), json);
    }
}
