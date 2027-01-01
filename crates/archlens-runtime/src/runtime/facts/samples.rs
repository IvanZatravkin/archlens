use std::collections::HashMap;

use indexmap::{IndexMap, IndexSet};

use archlens_core::runtime::model::RuntimeAnalyzeInput;

use super::sources::{self, FrameInfo, Resolver};

pub(super) struct PairData {
    pub(super) caller_file: String,
    pub(super) callee_file: String,
    pub(super) union_ms: f64,
    pub(super) line: Option<u32>,
    pub(super) line_ms: f64,
}

pub(super) struct RouteData {
    pub(super) caller_folder: String,
    pub(super) callee_folder: String,
    pub(super) union_ms: f64,
    pub(super) callees: IndexSet<String>,
    pub(super) pairs: IndexSet<String>,
    pub(super) landings: IndexMap<String, f64>,
}

#[derive(Default)]
pub(super) struct Times {
    pub(super) self_ms: IndexMap<String, f64>,
    pub(super) stack_ms: IndexMap<String, f64>,
    pub(super) calls: IndexMap<String, f64>,
}

#[derive(Default)]
pub(super) struct ProfileSamples {
    pub(super) total_ms: f64,
    pub(super) leaf_captured_ms: f64,
    pub(super) leaf_external_ms: f64,
    pub(super) leaf_unmapped_ms: f64,
    pub(super) src_stack_ms: f64,
    pub(super) folders: Times,
    pub(super) units: Times,
    pub(super) pair_data: IndexMap<String, PairData>,
    pub(super) route_data: IndexMap<String, RouteData>,
    pub(super) calls_by_file: IndexMap<String, f64>,
    pub(super) unmapped_scripts: u64,
    pub(super) ambiguous_sources: u64,
    pub(super) coverage_missing: bool,
    pub(super) modules_with_subfolders: IndexSet<String>,
}

fn add(map: &mut IndexMap<String, f64>, key: String, value: f64) {
    *map.entry(key).or_insert(0.0) += value;
}

fn parent_by_id(cpu_profile: &archlens_core::runtime::model::CpuProfile) -> HashMap<i64, i64> {
    let mut parents = HashMap::new();
    for node in &cpu_profile.nodes {
        for &child in node.children.iter().flatten() {
            parents.insert(child, node.id);
        }
    }
    parents
}

fn frame_by_id(
    cpu_profile: &archlens_core::runtime::model::CpuProfile,
    resolver: &mut Resolver<'_>,
) -> IndexMap<i64, FrameInfo> {
    let mut frames = IndexMap::new();
    for node in &cpu_profile.nodes {
        let call_frame = &node.call_frame;
        let frame = resolver.frame(
            call_frame.url.as_deref().unwrap_or(""),
            call_frame.line_number,
            call_frame.column_number,
        );
        frames.insert(node.id, frame);
    }
    frames
}

fn sample_durations(
    cpu_profile: &archlens_core::runtime::model::CpuProfile,
) -> (IndexMap<i64, f64>, f64) {
    let mut ms_by_node: IndexMap<i64, f64> = IndexMap::new();
    let mut total_ms = 0.0;
    let deltas = &cpu_profile.time_deltas;
    for (i, &id) in cpu_profile.samples.iter().enumerate() {
        let delta = |at: usize| deltas.get(at).copied().flatten();
        let raw = delta(i + 1).or_else(|| delta(i));
        let duration_ms = (raw.unwrap_or(0.0) / 1000.0).max(0.0);
        *ms_by_node.entry(id).or_insert(0.0) += duration_ms;
        total_ms += duration_ms;
    }
    (ms_by_node, total_ms)
}

fn fold_profile_samples(
    ms_by_node: &IndexMap<i64, f64>,
    parent_by_id: &HashMap<i64, i64>,
    frame_by_id: &IndexMap<i64, FrameInfo>,
    folder_of: &dyn Fn(&str) -> String,
    unit_of: &dyn Fn(&str) -> String,
    facts: &mut ProfileSamples,
) {
    for (&node_id, &weight) in ms_by_node {
        match frame_by_id.get(&node_id) {
            Some(FrameInfo::Captured { file, .. }) => {
                facts.leaf_captured_ms += weight;
                add(&mut facts.folders.self_ms, folder_of(file), weight);
                add(&mut facts.units.self_ms, unit_of(file), weight);
            }
            Some(FrameInfo::Unmapped) => facts.leaf_unmapped_ms += weight,
            _ => facts.leaf_external_ms += weight,
        }

        let mut frames: Vec<(&str, Option<u32>)> = Vec::new();
        let mut visited: IndexSet<i64> = IndexSet::new();
        let mut current = Some(node_id);
        while let Some(id) = current.filter(|&id| visited.insert(id)) {
            if let Some(FrameInfo::Captured { file, line }) = frame_by_id.get(&id)
                && frames.last().is_none_or(|last| last.0 != file)
            {
                frames.push((file, *line));
            }
            current = parent_by_id.get(&id).copied();
        }
        if frames.is_empty() {
            continue;
        }

        facts.src_stack_ms += weight;
        let mut stack_folders: IndexSet<String> = IndexSet::new();
        let mut stack_units: IndexSet<String> = IndexSet::new();
        for &(file, _) in &frames {
            stack_folders.insert(folder_of(file));
            stack_units.insert(unit_of(file));
        }
        for folder in stack_folders {
            add(&mut facts.folders.stack_ms, folder, weight);
        }
        for unit in stack_units {
            add(&mut facts.units.stack_ms, unit, weight);
        }

        let mut seen_pairs: IndexSet<String> = IndexSet::new();
        let mut seen_routes: IndexSet<String> = IndexSet::new();
        let mut seen_landings: IndexSet<String> = IndexSet::new();
        for step in frames.windows(2) {
            let (callee, _) = step[0];
            let (caller, caller_line) = step[1];
            if callee == caller {
                continue;
            }

            let pair_key = format!("{caller}\0{callee}");
            if seen_pairs.insert(pair_key.clone()) {
                let record = facts
                    .pair_data
                    .entry(pair_key.clone())
                    .and_modify(|record| {
                        if caller_line.is_some() && weight > record.line_ms {
                            record.line = caller_line;
                            record.line_ms = weight;
                        }
                    })
                    .or_insert_with(|| PairData {
                        caller_file: caller.to_string(),
                        callee_file: callee.to_string(),
                        union_ms: 0.0,
                        line: caller_line,
                        line_ms: if caller_line.is_some() { weight } else { -1.0 },
                    });
                record.union_ms += weight;
            }

            let caller_folder = folder_of(caller);
            let callee_folder = folder_of(callee);
            if caller_folder == callee_folder {
                continue;
            }
            let route_key = format!("{caller_folder}\0{callee_folder}");
            let route = facts
                .route_data
                .entry(route_key.clone())
                .or_insert_with(|| RouteData {
                    caller_folder,
                    callee_folder,
                    union_ms: 0.0,
                    callees: IndexSet::new(),
                    pairs: IndexSet::new(),
                    landings: IndexMap::new(),
                });
            route.callees.insert(callee.to_string());
            route.pairs.insert(pair_key);
            if seen_routes.insert(route_key.clone()) {
                route.union_ms += weight;
            }
            let callee_unit = unit_of(callee);
            if seen_landings.insert(format!("{route_key}\0{callee_unit}")) {
                add(&mut route.landings, callee_unit, weight);
            }
        }
    }
}

pub(super) fn collect_profile_samples(
    input: &RuntimeAnalyzeInput,
    folder_depth: u32,
) -> Result<ProfileSamples, String> {
    let folder_of = |file: &str| super::folder_of(file, &input.graph, folder_depth);
    let subfolder_of = |file: &str| super::subfolder_of(file, &input.graph, folder_depth);

    let parents = parent_by_id(&input.cpu_profile);
    let mut resolver = Resolver::new(
        &input.bundles,
        input.source_map_lookup,
        &input.graph.captured_files,
        input.source_root.as_deref(),
    );
    let frames = frame_by_id(&input.cpu_profile, &mut resolver);

    let frame_files = frames.values().filter_map(|frame| match frame {
        FrameInfo::Captured { file, .. } => Some(file),
        _ => None,
    });
    let mut modules_with_subfolders = IndexSet::new();
    for file in input.graph.captured_files.iter().chain(frame_files) {
        let module = folder_of(file);
        if subfolder_of(file) != module {
            modules_with_subfolders.insert(module);
        }
    }
    let unit_of =
        |file: &str| super::unit_of(file, &input.graph, folder_depth, &modules_with_subfolders);

    let (ms_by_node, total_ms) = sample_durations(&input.cpu_profile);
    let mut facts = ProfileSamples {
        total_ms,
        modules_with_subfolders: modules_with_subfolders.clone(),
        ..ProfileSamples::default()
    };
    fold_profile_samples(
        &ms_by_node,
        &parents,
        &frames,
        &folder_of,
        &unit_of,
        &mut facts,
    );

    facts.coverage_missing = input.coverage.is_none();
    facts.calls_by_file = sources::coverage_calls(input.coverage.as_ref(), &mut resolver)?;
    facts.unmapped_scripts = (input
        .bundles
        .iter()
        .filter(|bundle| !bundle.has_source_map)
        .count()
        + resolver.unmapped_urls.len()) as u64;
    facts.ambiguous_sources = resolver.ambiguous.len() as u64;

    if !facts.coverage_missing {
        for file in &input.graph.captured_files {
            let folder = folder_of(file);
            let unit = unit_of(file);
            let calls = facts.calls_by_file.get(file).copied().unwrap_or(0.0);
            add(&mut facts.folders.calls, folder, calls);
            add(&mut facts.units.calls, unit, calls);
        }
    }
    Ok(facts)
}
