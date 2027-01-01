use indexmap::{IndexMap, IndexSet};

use crate::runtime::delta::{cmp_ci, descending};
use archlens_core::js::{js_trim, to_fixed, to_lower_case};
use archlens_core::runtime::model::{
    RuntimeAnalyzeInput, RuntimeFacts, RuntimeFilePairFact, RuntimeFolderFact, RuntimeLandingFact,
    RuntimeRouteFact, RuntimeTimeBreakdown,
};

use super::samples::{PairData, ProfileSamples, RouteData, Times};
use super::{folder_of, round_ms, round_share, unit_of};

fn folder_facts(
    keys: IndexSet<String>,
    times: &Times,
    total_ms: f64,
    coverage_missing: bool,
) -> Vec<RuntimeFolderFact> {
    let mut facts: Vec<RuntimeFolderFact> = keys
        .into_iter()
        .map(|folder| {
            let self_ms = times.self_ms.get(&folder).copied().unwrap_or(0.0);
            let stack_ms = times.stack_ms.get(&folder).copied().unwrap_or(0.0);
            let calls = times.calls.get(&folder).copied().unwrap_or(0.0);
            RuntimeFolderFact {
                self_ms: round_ms(self_ms),
                self_share: round_share(self_ms, total_ms),
                stack_ms: Some(round_ms(stack_ms)),
                stack_share: Some(round_share(stack_ms, total_ms)),
                calls: Some((!coverage_missing).then_some(calls)),
                folder,
            }
        })
        .collect();
    facts.sort_by(|a, b| {
        descending(a.self_ms, b.self_ms)
            .then_with(|| descending(a.stack_ms.unwrap_or(0.0), b.stack_ms.unwrap_or(0.0)))
            .then_with(|| cmp_ci(&a.folder, &b.folder))
    });
    facts
}

fn route_facts(
    route_data: IndexMap<String, RouteData>,
    folder_import_links: &IndexSet<String>,
    calls_by_file: &IndexMap<String, f64>,
    coverage_missing: bool,
    src_stack_ms: f64,
) -> Vec<RuntimeRouteFact> {
    let mut routes: Vec<RuntimeRouteFact> = route_data
        .into_values()
        .map(|route| {
            let mut landings: Vec<RuntimeLandingFact> = route
                .landings
                .into_iter()
                .map(|(folder, ms)| RuntimeLandingFact {
                    folder,
                    union_ms: round_ms(ms),
                    share: round_share(ms, src_stack_ms),
                })
                .collect();
            landings.sort_by(|a, b| {
                descending(a.union_ms, b.union_ms)
                    .then_with(|| descending(a.share, b.share))
                    .then_with(|| cmp_ci(&a.folder, &b.folder))
            });
            let no_import = !folder_import_links
                .contains(&format!("{}\0{}", route.caller_folder, route.callee_folder));
            RuntimeRouteFact {
                union_ms: round_ms(route.union_ms),
                share: round_share(route.union_ms, src_stack_ms),
                calls: (!coverage_missing).then(|| {
                    route
                        .callees
                        .iter()
                        .map(|callee| calls_by_file.get(callee).copied().unwrap_or(0.0))
                        .sum::<f64>()
                }),
                no_import,
                file_pairs: Some(route.pairs.len() as u64),
                landings: Some(landings),
                caller_folder: route.caller_folder,
                callee_folder: route.callee_folder,
            }
        })
        .collect();
    routes.sort_by(|a, b| {
        descending(a.union_ms, b.union_ms)
            .then_with(|| descending(a.share, b.share))
            .then_with(|| cmp_ci(&a.caller_folder, &b.caller_folder))
            .then_with(|| cmp_ci(&a.callee_folder, &b.callee_folder))
    });
    routes
}

fn file_pair_facts(
    pair_data: IndexMap<String, PairData>,
    input: &RuntimeAnalyzeInput,
    folder_depth: u32,
    calls_by_file: &IndexMap<String, f64>,
    coverage_missing: bool,
    src_stack_ms: f64,
) -> Vec<RuntimeFilePairFact> {
    let mut file_pairs: Vec<RuntimeFilePairFact> = pair_data
        .into_values()
        .map(|pair| RuntimeFilePairFact {
            caller_folder: folder_of(&pair.caller_file, &input.graph, folder_depth),
            callee_folder: folder_of(&pair.callee_file, &input.graph, folder_depth),
            union_ms: round_ms(pair.union_ms),
            share: round_share(pair.union_ms, src_stack_ms),
            calls: (!coverage_missing)
                .then(|| calls_by_file.get(&pair.callee_file).copied().unwrap_or(0.0)),
            no_import: !input
                .graph
                .file_import_links
                .contains(&format!("{}\0{}", pair.caller_file, pair.callee_file)),
            line: pair.line.filter(|&line| line >= 1),
            caller_file: pair.caller_file,
            callee_file: pair.callee_file,
        })
        .collect();
    file_pairs.sort_by(|a, b| {
        descending(a.union_ms, b.union_ms)
            .then_with(|| descending(a.share, b.share))
            .then_with(|| cmp_ci(&a.caller_file, &b.caller_file))
            .then_with(|| cmp_ci(&a.callee_file, &b.callee_file))
    });
    file_pairs
}

fn breakdown(samples: &ProfileSamples) -> RuntimeTimeBreakdown {
    RuntimeTimeBreakdown {
        total_ms: round_ms(samples.total_ms),
        captured_ms: round_ms(samples.leaf_captured_ms),
        external_ms: round_ms(samples.leaf_external_ms),
        unmapped_ms: round_ms(samples.leaf_unmapped_ms),
        captured_share: round_share(samples.leaf_captured_ms, samples.total_ms),
        external_share: round_share(samples.leaf_external_ms, samples.total_ms),
        unmapped_share: round_share(samples.leaf_unmapped_ms, samples.total_ms),
    }
}

fn status_lines(
    mut status_lines: Vec<String>,
    coverage_missing: bool,
    ambiguous_sources: u64,
    unmapped_scripts: u64,
    breakdown: &RuntimeTimeBreakdown,
    src_stack_ms: f64,
) -> Vec<String> {
    let pct = |share: f64| format!("{}%", to_fixed(share * 100.0, 1));
    let stack_captured_share = round_share(src_stack_ms, breakdown.total_ms);
    if coverage_missing
        && !status_lines
            .iter()
            .any(|line| to_lower_case(line).contains("coverage"))
    {
        status_lines.push(
            "Missing input: coverage.json (calls missing; showing CPU time only).".to_string(),
        );
    }
    if ambiguous_sources > 0 {
        let (noun, verb) = if ambiguous_sources == 1 {
            ("entry", "was")
        } else {
            ("entries", "were")
        };
        status_lines.push(format!(
            "Ambiguous sources: {ambiguous_sources} source-map {noun} matched multiple captured files and {verb} dropped."
        ));
    }
    status_lines.push(format!(
        "Window: in this window, {} captured leaf ({} captured on stack), {} external/libraries, {} unmapped ({unmapped_scripts} unmapped {}).",
        pct(breakdown.captured_share),
        pct(stack_captured_share),
        pct(breakdown.external_share),
        pct(breakdown.unmapped_share),
        if unmapped_scripts == 1 { "script" } else { "scripts" }
    ));
    status_lines
}

fn trimmed(value: Option<String>) -> Option<String> {
    value
        .map(|value| js_trim(&value).to_string())
        .filter(|value| !value.is_empty())
}

pub(super) fn aggregate_runtime_facts(
    input: RuntimeAnalyzeInput,
    folder_depth: u32,
    folder_import_links: IndexSet<String>,
    samples: ProfileSamples,
) -> RuntimeFacts {
    let breakdown = breakdown(&samples);
    let routes = route_facts(
        samples.route_data,
        &folder_import_links,
        &samples.calls_by_file,
        samples.coverage_missing,
        samples.src_stack_ms,
    );

    let mut all_folders: IndexSet<String> = IndexSet::new();
    let mut all_units: IndexSet<String> = IndexSet::new();
    for file in &input.graph.captured_files {
        all_folders.insert(folder_of(file, &input.graph, folder_depth));
        all_units.insert(unit_of(
            file,
            &input.graph,
            folder_depth,
            &samples.modules_with_subfolders,
        ));
    }
    all_folders.extend(
        samples
            .folders
            .self_ms
            .keys()
            .chain(samples.folders.stack_ms.keys())
            .cloned(),
    );
    all_units.extend(
        samples
            .units
            .self_ms
            .keys()
            .chain(samples.units.stack_ms.keys())
            .cloned(),
    );

    let folder_rows = folder_facts(
        all_folders,
        &samples.folders,
        samples.src_stack_ms,
        samples.coverage_missing,
    );
    let unit_rows = folder_facts(
        all_units,
        &samples.units,
        samples.src_stack_ms,
        samples.coverage_missing,
    );
    let file_pairs = file_pair_facts(
        samples.pair_data,
        &input,
        folder_depth,
        &samples.calls_by_file,
        samples.coverage_missing,
        samples.src_stack_ms,
    );

    let status_lines = status_lines(
        input.status_lines,
        samples.coverage_missing,
        samples.ambiguous_sources,
        samples.unmapped_scripts,
        &breakdown,
        samples.src_stack_ms,
    );
    RuntimeFacts {
        schema_version: 1,
        view: "runtime-routes".to_string(),
        head_revision: input.graph.head_revision.clone(),
        profile_revision: input.profile_revision,
        command: trimmed(input.command),
        chrome_version: trimmed(input.chrome_version),
        folder_depth,
        coverage_missing: samples.coverage_missing,
        unmapped_scripts: samples.unmapped_scripts,
        ambiguous_sources: samples.ambiguous_sources,
        breakdown,
        routes,
        folders: folder_rows,
        subfolders: Some(unit_rows),
        file_pairs: Some(file_pairs),
        status_lines,
    }
}
