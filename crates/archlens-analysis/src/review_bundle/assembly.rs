use std::collections::BTreeMap;

use archlens_change::change_flows::{AuthoredFlows, project_change_flows};
use archlens_change::change_route::route_node_ids;
use archlens_core::config::UserConfig;
use archlens_core::diagram::model::LinksSource;
use archlens_core::model::{
    AuthoredFlowsDocument, RejectedFlowsNotice, ReviewViewsData, RustGraphData,
};
use archlens_core::review_bundle::{BundleError, MeasuredInputs, attach_measured_inputs};
use archlens_core::workspace::model::HistoryData;
use archlens_review::review_bundle::{AnalyzedSides, build_views};
use archlens_types::Snapshot;
use indexmap::IndexMap;

use crate::build_rust_graph;

const ANALYSIS_PHASE: &str = "TS and execution analysis";
const ASSEMBLY_PHASE: &str = "Execution/views assembly";

fn rust_graph_phase(
    base: &Snapshot,
    head: &Snapshot,
    on_phase: &mut dyn FnMut(&str, bool),
) -> Result<Option<RustGraphData>, BundleError> {
    on_phase("Rust graph", true);
    let graph = build_rust_graph(base, head);
    on_phase("Rust graph", false);
    graph.map_err(BundleError)
}

pub struct ReviewBundleInputs<'a> {
    pub config: UserConfig,
    pub renames: BTreeMap<String, String>,
    pub title: String,
    pub measured: MeasuredInputs,
    pub history: Option<HistoryData>,
    /// `onPhase`: a phase name, with `true` at its start and `false` at its end.
    pub on_phase: &'a mut dyn FnMut(&str, bool),
    /// Analysis in workers, as the `facts` command runs it: the Rust graph is reported inside
    /// the analysis phase instead of after assembly.
    pub analysis_in_workers: bool,
}

/// The order a review writes its sources in, which is the order they were captured in.
fn in_captured_order(
    mut files: BTreeMap<String, String>,
    inventory: Option<&[String]>,
) -> IndexMap<String, String> {
    let mut ordered = IndexMap::with_capacity(files.len());
    for path in inventory.unwrap_or_default() {
        if let Some(text) = files.remove(path) {
            ordered.insert(path.clone(), text);
        }
    }
    ordered.extend(files);
    ordered
}

/// Builds the parts the report reads; `decisions`, `diagrams` and `changeFlows` are left out.
/// Its partial output can be cached as a report bundle but is not a complete saved review.
///
/// Pass the same snapshot twice for a one-sided bundle. A runtime join, which the command
/// runs afterwards, must see no `history` unless the command attaches it later.
pub fn assemble_review_bundle(
    base: &Snapshot,
    head: &Snapshot,
    inputs: ReviewBundleInputs<'_>,
) -> Result<ReviewViewsData, BundleError> {
    let ReviewBundleInputs {
        config,
        renames,
        title,
        measured,
        history,
        on_phase,
        analysis_in_workers,
    } = inputs;
    let execution = super::program::execution_options(&config)?;
    let one_sided = std::ptr::eq(base, head);
    on_phase(ANALYSIS_PHASE, true);
    let parallel_rust = analysis_in_workers
        .then(|| rust_graph_phase(base, head, on_phase))
        .transpose()?;
    let sides = super::program::analyze_both(
        (!one_sided).then_some(base),
        head,
        &config,
        &execution,
        false,
    );
    on_phase(ANALYSIS_PHASE, false);
    let sides = sides?;
    on_phase(ASSEMBLY_PHASE, true);
    let mut data = build_views(base, head, sides, &config, &renames, None)?;
    data.review.sources.base = in_captured_order(base.files.clone(), base.inventory.as_deref());
    data.review.sources.head = in_captured_order(head.files.clone(), head.inventory.as_deref());
    data.review.sources_shared = one_sided;
    data.title = title;
    on_phase(ASSEMBLY_PHASE, false);
    attach_measured_inputs(&mut data, measured);
    data.history = history;
    data.rust = match parallel_rust {
        Some(graph) => graph,
        None => rust_graph_phase(base, head, on_phase)?,
    };
    Ok(data)
}

pub type AttachRuntime<'a> = dyn FnMut(&mut ReviewViewsData) -> Result<(), String> + 'a;

pub struct FullReviewInputs<'a> {
    pub config: &'a UserConfig,
    pub renames: BTreeMap<String, String>,
    pub title: String,
    pub links: Vec<LinksSource>,
    pub flows: Option<AuthoredFlowsDocument>,
    /// Joins the runtime input; runs before history is attached.
    pub attach_runtime: Option<&'a mut AttachRuntime<'a>>,
    pub measured: MeasuredInputs,
    pub history: Option<HistoryData>,
    /// Given when structural history already needed them.
    pub sides: Option<AnalyzedSides>,
    /// `onPhase`: a phase name, with `true` at its start and `false` at its end.
    pub on_phase: &'a mut dyn FnMut(&str, bool),
}

fn rejected_flows(rejected: &RejectedFlowsNotice) -> BundleError {
    let RejectedFlowsNotice {
        path,
        reason,
        expected,
        actual,
        ..
    } = rejected;
    let got = |value: &Option<String>| value.as_deref().unwrap_or("missing").to_owned();
    BundleError(format!(
        "rejected-flows ({path}): {reason}. Expected base={}, head={}, fingerprint={}; got \
         base={}, head={}, fingerprint={}.",
        expected.base_revision,
        expected.head_revision,
        expected.fingerprint,
        got(&actual.base_revision),
        got(&actual.head_revision),
        got(&actual.fingerprint),
    ))
}

/// The review command's bundle. No base means one revision, which is both sides.
pub fn assemble_full_review(
    base: Option<Snapshot>,
    mut head: Snapshot,
    inputs: FullReviewInputs<'_>,
) -> Result<ReviewViewsData, BundleError> {
    let FullReviewInputs {
        config,
        renames,
        title,
        links,
        flows,
        attach_runtime,
        measured,
        history,
        sides,
        on_phase,
    } = inputs;
    let mut base = base;
    let sides = match sides {
        Some(sides) => sides,
        None => {
            on_phase(ANALYSIS_PHASE, true);
            let sides = super::program::analyze_sides(base.as_ref(), &head, config);
            on_phase(ANALYSIS_PHASE, false);
            sides?
        }
    };
    on_phase(ASSEMBLY_PHASE, true);
    let views = build_views(
        base.as_ref().unwrap_or(&head),
        &head,
        sides,
        config,
        &renames,
        Some(&links),
    );
    let mut data = views?;
    // The texts move from the snapshots into the review, so that they are held once.
    let into_review = |snapshot: &mut Snapshot| {
        let files = std::mem::take(&mut snapshot.files);
        in_captured_order(files, snapshot.inventory.as_deref())
    };
    data.review.sources.head = into_review(&mut head);
    data.review.sources.base = match &mut base {
        Some(base) => into_review(base),
        None => data.review.sources.head.clone(),
    };
    data.review.sources_shared = base.is_none();
    let route = route_node_ids(&data).map_err(BundleError)?;
    let authored = flows.as_ref().map(AuthoredFlows::Parsed);
    data.change_flows = Some(project_change_flows(&data, authored, &route));
    on_phase(ASSEMBLY_PHASE, false);
    if let Some(rejected) = data
        .change_flows
        .as_ref()
        .and_then(|flows| flows.rejected.as_ref())
    {
        return Err(rejected_flows(rejected));
    }
    if let Some(attach) = attach_runtime {
        attach(&mut data).map_err(BundleError)?;
    }
    attach_measured_inputs(&mut data, measured);
    data.history = history;

    // The Rust graph reads snapshots, so the texts are lent back to them for it.
    let lend = |sources: &mut IndexMap<String, String>, snapshot: &mut Snapshot| {
        snapshot.files = std::mem::take(sources).into_iter().collect();
    };
    let one_sided = base.is_none();
    lend(&mut data.review.sources.head, &mut head);
    if let Some(base) = &mut base {
        lend(&mut data.review.sources.base, base);
    }
    data.rust = rust_graph_phase(base.as_ref().unwrap_or(&head), &head, on_phase)?;
    data.review.sources.head = into_review(&mut head);
    if !one_sided && let Some(base) = &mut base {
        data.review.sources.base = into_review(base);
    }
    data.title = title;
    Ok(data)
}
