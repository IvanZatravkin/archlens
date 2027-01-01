use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnitDetailFact {
    pub kind: String,
    pub file: String,
    pub line: u32,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuietUnitFact {
    pub id: String,
    pub name: String,
    pub unit_kind: String,
    pub status: String,
    pub exported: bool,
    pub folder: String,
    pub file: String,
    pub start_line: u32,
    pub end_line: u32,
    pub gates_added: u64,
    pub gates_removed: u64,
    pub gates_modified: u64,
    pub gates_changed: u64,
    pub guarded_ops_changed: u64,
    pub writes_changed: u64,
    pub throws_changed: u64,
    pub defaults_changed: u64,
    pub decision_shape_changed: bool,
    pub decision_changed: bool,
    pub api_changed: bool,
    pub removed_export: bool,
    pub contract_changed: bool,
    pub contract_edges: u64,
    pub unchanged_callers: u64,
    pub prod_callers: u64,
    pub test_callers: u64,
    pub details: Vec<UnitDetailFact>,
    /// `quiet`, `both` or `contract`.
    pub change_class: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuietFolderFact {
    pub label: String,
    pub area: String,
    pub base_files: u64,
    pub head_files: u64,
    pub changed_files: u64,
    pub changed_lines: u64,
    pub modified_decls: u64,
    pub total_units: u64,
    pub quiet_units: u64,
    pub both_units: u64,
    pub contract_only_units: u64,
    pub decision_units: u64,
    pub contract_units: u64,
    pub gate_throw_default_deltas: u64,
    pub write_deltas: u64,
    pub guarded_op_deltas: u64,
    pub removed_exports: u64,
    pub unchanged_callers: u64,
    pub untested_decision_units: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackSpec {
    pub key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sub_key: Option<String>,
    pub label: String,
    pub scale: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuietChangesFacts {
    /// `RV2`.
    pub view: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_revision: Option<String>,
    pub commits_count: u64,
    pub decisions_present: bool,
    pub folder_depth: u32,
    pub tracks: Vec<TrackSpec>,
    pub notes: Vec<String>,
    pub folders: Vec<QuietFolderFact>,
    pub all_folders: Vec<QuietFolderFact>,
    pub scatter_folders: Vec<String>,
    pub t2_labelled: Vec<String>,
    pub t3_labelled: Vec<String>,
    pub units: Vec<QuietUnitFact>,
}
