//! Connector checks and measured facts stored in reviews.

use indexmap::IndexMap;
use serde::de::Error as _;
use serde::ser::Error as _;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Map, Value};

use crate::js::serialize_numbers;

pub const FRAME_ACCESS_MODES: [&str; 7] = [
    "clear-write",
    "load-write",
    "sample",
    "storage-read",
    "storage-write",
    "cpu-upload",
    "blit-read",
];
pub const FRAME_LOAD_OPS: [&str; 3] = ["clear", "load", "dont-care"];
pub const FRAME_STORE_OPS: [&str; 2] = ["store", "discard"];
pub const FRAME_STEP_KINDS: [&str; 5] =
    ["render-pass", "compute-pass", "upload", "copy", "present"];

// @topic external-input-connectors
/// A process or thread id: a number or a string.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum TraceTrackId {
    Number(#[serde(serialize_with = "serialize_numbers")] f64),
    Name(String),
}

/// One of `FRAME_ACCESS_MODES`.
pub type FrameAccessMode = String;
/// One of `FRAME_LOAD_OPS`.
pub type FrameLoadOp = String;

/// `string | number | boolean` values keyed by name.
pub type GpuFrameScenario = IndexMap<String, Value>;

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevisionCheck {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected_revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actual_revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected_side: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentCheck {
    pub status: String,
    pub kind: String,
    pub matched_files: u64,
    pub mapped_files: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mismatched_files: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub missing_from_capture: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputCheckEntry {
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// Explicit suite id from the manifest entry; pairs outcome sources across sides.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suite: Option<String>,
    pub presence: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MissingInputReport {
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub reason: String,
    pub impact: String,
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorChecks {
    pub revision: RevisionCheck,
    pub content: ContentCheck,
    pub presence: String,
    pub schema: String,
    pub inputs: Vec<InputCheckEntry>,
    pub missing_inputs: Vec<MissingInputReport>,
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorResult<F = Value> {
    pub schema_version: u32,
    pub connector_id: String,
    pub facts: Option<F>,
    pub checks: ConnectorChecks,
    pub status_lines: Vec<String>,
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IstanbulFileCoverage {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_numbers"
    )]
    pub s: Option<IndexMap<String, Option<f64>>>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_numbers"
    )]
    pub f: Option<IndexMap<String, Option<f64>>>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_numbers"
    )]
    pub b: Option<IndexMap<String, Vec<Option<f64>>>>,
    /// What TypeScript counts otherwise than the typed counts here can say, or stops on.
    #[serde(skip)]
    pub uncountable: Option<String>,
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverageInput {
    /// The parsed JSON as it came: span maps beyond `IstanbulFileCoverage` are read and kept, and
    /// revision keys beside the files hold strings.
    pub entries: IndexMap<String, Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub coverage_root: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_path: Option<String>,
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestCaseFact {
    pub name: String,
    pub file: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    pub status: String,
    #[serde(serialize_with = "serialize_numbers")]
    pub duration_ms: f64,
    pub failure_messages: Vec<String>,
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestSuiteFact {
    pub file: String,
    pub status: String,
    #[serde(serialize_with = "serialize_numbers")]
    pub duration_ms: f64,
    /// Saved totals include zero substitutions and cannot establish complete timing.
    #[serde(skip)]
    pub duration_complete: bool,
    pub total_tests: u64,
    pub passed_tests: u64,
    pub failed_tests: u64,
    pub skipped_tests: u64,
    pub tests: Vec<TestCaseFact>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exercised_files: Option<Vec<String>>,
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestResultsFacts {
    pub schema_version: u32,
    pub framework: String,
    #[serde(serialize_with = "serialize_numbers")]
    pub total_duration_ms: f64,
    pub total_suites: u64,
    pub total_tests: u64,
    pub passed_tests: u64,
    pub failed_tests: u64,
    pub skipped_tests: u64,
    pub mapping_available: bool,
    pub suites: Vec<TestSuiteFact>,
    pub failures: Vec<TestCaseFact>,
    pub test_to_files: IndexMap<String, Vec<String>>,
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceTrackProcess {
    pub pid: TraceTrackId,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceTrackThread {
    pub pid: TraceTrackId,
    pub tid: TraceTrackId,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceSpanFact {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cat: Option<String>,
    pub pid: TraceTrackId,
    pub tid: TraceTrackId,
    #[serde(serialize_with = "serialize_numbers")]
    pub ts: f64,
    #[serde(serialize_with = "serialize_numbers")]
    pub dur: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unmeasured: Option<bool>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_numbers"
    )]
    pub resolution_us: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub args: Option<Map<String, Value>>,
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceInstantFact {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cat: Option<String>,
    pub pid: TraceTrackId,
    pub tid: TraceTrackId,
    #[serde(serialize_with = "serialize_numbers")]
    pub ts: f64,
    pub scope: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unmeasured: Option<bool>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_numbers"
    )]
    pub resolution_us: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub args: Option<Map<String, Value>>,
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceSpansFacts {
    pub schema_version: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_time_unit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(serialize_with = "serialize_numbers")]
    pub min_ts_us: Option<f64>,
    #[serde(serialize_with = "serialize_numbers")]
    pub max_ts_us: Option<f64>,
    pub processes: Vec<TraceTrackProcess>,
    pub threads: Vec<TraceTrackThread>,
    pub spans: Vec<TraceSpanFact>,
    pub instants: Vec<TraceInstantFact>,
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GateEntryFact {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub passed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(remote = "Self", rename_all = "camelCase")]
pub struct GatesFacts {
    pub schema_version: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    pub total_gates: u64,
    pub passed_gates: u64,
    pub failed_gates: u64,
    pub gates: Vec<GateEntryFact>,
    /// TypeScript adds a revision taken from the manifest after the other keys, and writes the
    /// document's own near the start.
    #[serde(skip)]
    pub revision_last: bool,
}

impl Serialize for GatesFacts {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        if !self.revision_last {
            return GatesFacts::serialize(self, serializer);
        }
        let mut facts =
            GatesFacts::serialize(self, serde_json::value::Serializer).map_err(S::Error::custom)?;
        if let Some(facts) = facts.as_object_mut()
            && let Some(revision) = facts.shift_remove("revision")
        {
            facts.insert("revision".into(), revision);
        }
        Serialize::serialize(&facts, serializer)
    }
}

/// A stored review is read and written again, so where its revision stood is kept.
impl<'de> Deserialize<'de> for GatesFacts {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let facts = Value::deserialize(deserializer)?;
        let revision_last = facts
            .as_object()
            .and_then(|facts| facts.keys().next_back())
            .is_some_and(|key| key == "revision");
        let mut facts = GatesFacts::deserialize(facts).map_err(D::Error::custom)?;
        facts.revision_last = revision_last;
        Ok(facts)
    }
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuFrameMeasuredFlags {
    pub pass_counts: bool,
    pub timestamps: bool,
    pub resource_accesses: bool,
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuFramePassAnchor {
    pub file: String,
    pub line: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_line: Option<u32>,
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuFrameAccessFact {
    pub resource: String,
    pub mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub slot: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuFramePassFact {
    pub id: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recorded_ops: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub encoded_passes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub targets: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub load_op: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub store_op: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub executed: Option<bool>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_numbers"
    )]
    pub duration_us: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub accesses: Option<Vec<GpuFrameAccessFact>>,
    pub anchor: GpuFramePassAnchor,
}

// @topic external-input-connectors
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuFrameFacts {
    pub schema_version: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
    pub backend: String,
    pub scope: String,
    pub scenario: GpuFrameScenario,
    pub measured: GpuFrameMeasuredFlags,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    pub passes: Vec<GpuFramePassFact>,
}
