use super::{
    ArrowProofLevel, PortProofLevel, VISIBLE_WIRE_PROOF_TAGS, deserialize_raw,
    deserialize_required_raw, proof_display, string_union,
};
use crate::doc::Raw;
use serde::{Deserialize, Serialize};

// @topic report-claim-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportTypeModel {
    pub id: String,
    #[serde(deserialize_with = "deserialize_required_raw")]
    pub label: Raw,
    #[serde(deserialize_with = "deserialize_required_raw")]
    pub kind: Raw,
    pub proof: PortProofLevel,
    pub proof_detail: String,
    #[serde(deserialize_with = "deserialize_required_raw")]
    pub definition: Raw,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_raw"
    )]
    pub authored_definition: Option<Raw>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_raw"
    )]
    pub caption: Option<Raw>,
    pub panel_id: String,
}

// @topic report-claim-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedPortTypeDef {
    #[serde(deserialize_with = "deserialize_required_raw")]
    pub name: Raw,
    #[serde(deserialize_with = "deserialize_required_raw")]
    pub kind: Raw,
    #[serde(deserialize_with = "deserialize_required_raw")]
    pub definition: Raw,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_raw"
    )]
    pub authored_definition: Option<Raw>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub panel_id: Option<String>,
}

// @topic report-claim-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortFeedback {
    pub arrow_id: String,
    pub label: String,
    pub proof: ArrowProofLevel,
}

// @topic report-claim-checking
pub fn feedback_label(entries: &[PortFeedback]) -> String {
    entries
        .iter()
        .map(|entry| {
            if VISIBLE_WIRE_PROOF_TAGS.contains(&entry.proof) {
                format!("{} ({})", entry.label, proof_display(entry.proof).short_tag)
            } else {
                entry.label.clone()
            }
        })
        .collect::<Vec<_>>()
        .join(" · ")
}

string_union!(PortDirection { Input = "input", Output = "output" });
string_union!(PortWiring { Wired = "wired", Boundary = "boundary", Unwired = "unwired" });

// @topic report-claim-checking
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortModel {
    pub id: String,
    pub direction: PortDirection,
    pub name: String,
    /// Compiler, Naga or syntax-derived signature when available, otherwise the authored `type`.
    /// Authored values pass through unchecked, so these keep their type.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_raw"
    )]
    pub display_type: Option<Raw>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_raw"
    )]
    pub authored_type: Option<Raw>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_raw"
    )]
    pub derived_type: Option<Raw>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_raw"
    )]
    pub type_ref: Option<Raw>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_raw"
    )]
    pub mode: Option<Raw>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_raw"
    )]
    pub slot: Option<Raw>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_raw"
    )]
    pub version: Option<Raw>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_raw"
    )]
    pub source_tag: Option<Raw>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_raw"
    )]
    pub to_tag: Option<Raw>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_raw"
    )]
    pub message_id: Option<Raw>,
    pub proof: PortProofLevel,
    pub proof_detail: String,
    pub panel_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wiring: Option<PortWiring>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub resolved_definitions: Vec<ResolvedPortTypeDef>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub feedback: Vec<PortFeedback>,
}
