//! Mirrors `src/runtime/delta.ts`.

use std::cmp::Ordering;
use std::sync::LazyLock;

use crate::runtime::validate::validate_runtime_delta_facts;
use archlens_core::connectors::checks::revisions_agree;
use archlens_core::js::{number_to_string, to_fixed};
use archlens_core::runtime::model::{
    RuntimeDeltaFacts, RuntimeDeltaFolderFact, RuntimeDeltaProfileSummary, RuntimeDeltaRouteFact,
    RuntimeDeltaThreshold, RuntimeFacts,
};

mod routes;
mod scenario;

#[cfg(test)]
mod tests;

pub(crate) use archlens_core::js::cmp_ci;
pub use scenario::{ScenarioCommandInput, compare_scenario_commands, normalize_scenario_command};

/// Relative-plus-floor thresholds fitted on three deterministic same-revision repeats of one
/// repository 3af17adbd (det-r1, det-r2, det-r3; 1,200 stepped frames, 50 fixed casts): covers 38/39
/// routes (max 0.51 pp / 8.2% above 1% share) and 15/17 active folders (max 0.30 pp / 10.3% above
/// 1%), excluding the single V8 JIT inlining swing on state/defenseInstance -> engine/utils.
pub static MEASURED_NOISE_THRESHOLD: LazyLock<RuntimeDeltaThreshold> =
    LazyLock::new(|| RuntimeDeltaThreshold {
        abs_floor: 0.015,
        relative_factor: 0.2,
        min_share_floor: 0.01,
        source:
            "deterministic repeats, n=3 (38/39 routes, 15/17 folders; JIT inlining swing excluded)"
                .to_string(),
    });

/// `b - a` as a sort comparator result.
pub(crate) fn descending(a: f64, b: f64) -> Ordering {
    b.partial_cmp(&a).unwrap_or(Ordering::Equal)
}

fn revision_of(facts: &RuntimeFacts) -> Option<String> {
    facts
        .profile_revision
        .clone()
        .or_else(|| facts.head_revision.clone())
}

fn summarize_profile(facts: &RuntimeFacts) -> RuntimeDeltaProfileSummary {
    RuntimeDeltaProfileSummary {
        revision: revision_of(facts).filter(|r| !r.is_empty()),
        command: facts.command.clone().filter(|c| !c.is_empty()),
        coverage_missing: facts.coverage_missing,
        captured_share: facts.breakdown.captured_share,
        external_share: facts.breakdown.external_share,
        unmapped_share: facts.breakdown.unmapped_share,
        total_ms: facts.breakdown.total_ms,
        status_lines: facts.status_lines.clone(),
    }
}

fn classify_share_delta(
    base_share: f64,
    head_share: f64,
    threshold: &RuntimeDeltaThreshold,
) -> &'static str {
    let peak = base_share.max(head_share);
    if peak < threshold.min_share_floor {
        return "within-noise";
    }
    let gate = threshold.abs_floor.max(threshold.relative_factor * peak);
    let delta = head_share - base_share;
    if delta > gate {
        "hotter"
    } else if delta < -gate {
        "cooler"
    } else {
        "within-noise"
    }
}

fn changed(verdict: &str) -> bool {
    verdict == "hotter" || verdict == "cooler"
}

// @topic source-map-runtime
/// What `partition_delta_rows` reads from a row.
pub trait DeltaRow {
    fn verdict(&self) -> &str;
    fn presence(&self) -> &str;
}

impl DeltaRow for RuntimeDeltaRouteFact {
    fn verdict(&self) -> &str {
        &self.verdict
    }
    fn presence(&self) -> &str {
        &self.presence
    }
}

impl DeltaRow for RuntimeDeltaFolderFact {
    fn verdict(&self) -> &str {
        &self.verdict
    }
    fn presence(&self) -> &str {
        &self.presence
    }
}

// @topic source-map-runtime
pub struct PartitionedRows<'a, T> {
    pub shown: Vec<&'a T>,
    pub rest: Vec<&'a T>,
}

// @topic source-map-runtime
/// Selects up to `limit` delta rows while guaranteeing every row beyond the noise threshold and
/// every new/gone row at or above `min_share_floor` appears in `shown`.
pub fn partition_delta_rows<'a, T: DeltaRow>(
    rows: &'a [T],
    share_of: impl Fn(&T) -> f64,
    min_share_floor: f64,
    limit: usize,
) -> PartitionedRows<'a, T> {
    let significant = |row: &T| {
        changed(row.verdict())
            || (matches!(row.presence(), "new" | "gone") && share_of(row) >= min_share_floor)
    };
    let (mut shown, others): (Vec<&T>, Vec<&T>) = rows.iter().partition(|r| significant(r));
    let room = limit.saturating_sub(shown.len()).min(others.len());
    shown.extend(&others[..room]);
    PartitionedRows {
        shown,
        rest: others[room..].to_vec(),
    }
}

// @topic source-map-runtime
/// The parts of a `RuntimeDeltaThreshold` a caller replaces.
#[derive(Clone, Debug, Default)]
pub struct RuntimeDeltaThresholdOverride {
    pub abs_floor: Option<f64>,
    pub relative_factor: Option<f64>,
    pub min_share_floor: Option<f64>,
    pub source: Option<String>,
}

// @topic source-map-runtime
pub struct CompareRuntimeInput<'a> {
    pub head: &'a RuntimeFacts,
    pub base: Option<&'a RuntimeFacts>,
    pub threshold: Option<RuntimeDeltaThresholdOverride>,
    pub ancestry: Option<String>,
    pub scenario: Option<String>,
    pub base_strip_paths: Vec<String>,
    pub head_strip_paths: Vec<String>,
    pub base_source_root: Option<String>,
    pub head_source_root: Option<String>,
}

fn pct(v: f64) -> String {
    format!("{}%", to_fixed(v * 100.0, 1))
}

fn rel_pct(v: f64) -> String {
    let rounded: f64 = to_fixed(v * 100.0, 1).parse().unwrap_or(f64::NAN);
    format!("{}%", number_to_string(rounded))
}

fn threshold_line(t: &RuntimeDeltaThreshold) -> String {
    format!(
        "Threshold: route |Δshare| & folder |ΔselfShare| > max({} pp, {} × max(base, head)), min share {} ({}).",
        to_fixed(t.abs_floor * 100.0, 1),
        rel_pct(t.relative_factor),
        pct(t.min_share_floor),
        t.source
    )
}

fn validated(facts: &RuntimeDeltaFacts) -> Result<RuntimeDeltaFacts, String> {
    let value = serde_json::to_value(facts).map_err(|e| e.to_string())?;
    validate_runtime_delta_facts(&value)
}

fn snapshot_delta(
    head: &RuntimeFacts,
    head_revision: Option<String>,
    head_profile: RuntimeDeltaProfileSummary,
    threshold: RuntimeDeltaThreshold,
    threshold_line: String,
) -> Result<RuntimeDeltaFacts, String> {
    let claim_note = "no base profile: no change claim".to_string();
    let mut status_lines = vec![
        format!(
            "Snapshot: {claim_note} ({}).",
            head_revision.as_deref().unwrap_or("head")
        ),
        threshold_line,
    ];
    status_lines.extend(head.status_lines.iter().cloned());
    validated(&RuntimeDeltaFacts {
        schema_version: 1,
        view: "runtime-delta".to_string(),
        mode: "snapshot".to_string(),
        folder_depth: head.folder_depth,
        head_revision: head_revision.filter(|r| !r.is_empty()),
        base_revision: None,
        ancestry: "unchecked".to_string(),
        scenario: "unchecked".to_string(),
        head_profile,
        base_profile: None,
        threshold,
        claim_note,
        warnings: Vec::new(),
        routes: routes::snapshot_routes(head),
        folders: routes::snapshot_folders(head),
        status_lines,
    })
}

// @topic source-map-runtime
/// Compares base and head `RuntimeFacts` by captured-time shares against the measured noise
/// threshold, or emits a single-profile snapshot when no base profile exists.
pub fn build_runtime_delta(input: CompareRuntimeInput) -> Result<RuntimeDeltaFacts, String> {
    let head = input.head;
    let measured = MEASURED_NOISE_THRESHOLD.clone();
    let replaced = input.threshold.unwrap_or_default();
    let threshold = RuntimeDeltaThreshold {
        abs_floor: replaced.abs_floor.unwrap_or(measured.abs_floor),
        relative_factor: replaced.relative_factor.unwrap_or(measured.relative_factor),
        min_share_floor: replaced.min_share_floor.unwrap_or(measured.min_share_floor),
        source: replaced.source.unwrap_or(measured.source),
    };
    let head_revision = revision_of(head);
    let head_profile = summarize_profile(head);
    let threshold_line = threshold_line(&threshold);

    let Some(base) = input.base else {
        return snapshot_delta(head, head_revision, head_profile, threshold, threshold_line);
    };

    let base_revision = revision_of(base);
    let base_profile = summarize_profile(base);
    let ancestry = input.ancestry.unwrap_or_else(|| {
        if revisions_agree(
            base_revision.as_deref().unwrap_or(""),
            head_revision.as_deref().unwrap_or(""),
        ) {
            "ancestor".to_string()
        } else {
            "unchecked".to_string()
        }
    });
    let scenario = input.scenario.unwrap_or_else(|| {
        compare_scenario_commands(
            ScenarioCommandInput {
                command: base.command.as_deref(),
                strip_paths: &input.base_strip_paths,
                chrome_version: base.chrome_version.as_deref(),
                source_root: input.base_source_root.as_deref(),
            },
            ScenarioCommandInput {
                command: head.command.as_deref(),
                strip_paths: &input.head_strip_paths,
                chrome_version: head.chrome_version.as_deref(),
                source_root: input.head_source_root.as_deref(),
            },
        )
        .to_string()
    });

    let mut warnings = Vec::new();
    if ancestry == "not-ancestor" {
        warnings.push(format!(
            "Base profile revision ({}) is not an ancestor of head revision ({}); share differences may reflect unrelated branch history.",
            base_revision.as_deref().unwrap_or("unknown"),
            head_revision.as_deref().unwrap_or("unknown")
        ));
    }
    if scenario == "mismatch" {
        warnings.push(format!(
            "Scenario differs between base and head profiles (base: \"{}\"; head: \"{}\"); share comparison may not reflect the same workload.",
            base.command.as_deref().unwrap_or("missing"),
            head.command.as_deref().unwrap_or("missing")
        ));
    }

    let routes = routes::compared_routes(base, head, &threshold);
    let folders = routes::compared_folders(base, head, &threshold);
    let claim_note = routes::claim_note(&routes, &folders, threshold.min_share_floor);

    let mut status_lines = vec![threshold_line];
    status_lines.extend(warnings.iter().map(|w| format!("Warning: {w}")));
    if ancestry == "unchecked" {
        status_lines.push(
            "Ancestry: unchecked (base-to-head git ancestry could not be verified without repository history)."
                .to_string(),
        );
    }
    if scenario == "unchecked" {
        status_lines.push(
            "Scenario: unchecked (command metadata missing in one or both manifests).".to_string(),
        );
    }
    status_lines.extend(head.status_lines.iter().map(|l| format!("Head {l}")));
    status_lines.extend(base.status_lines.iter().map(|l| format!("Base {l}")));

    validated(&RuntimeDeltaFacts {
        schema_version: 1,
        view: "runtime-delta".to_string(),
        mode: "comparison".to_string(),
        folder_depth: head.folder_depth,
        head_revision: head_revision.filter(|r| !r.is_empty()),
        base_revision: base_revision.filter(|r| !r.is_empty()),
        ancestry,
        scenario,
        head_profile,
        base_profile: Some(base_profile),
        threshold,
        claim_note,
        warnings,
        routes,
        folders,
        status_lines,
    })
}
