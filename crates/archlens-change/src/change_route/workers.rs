use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use indexmap::IndexMap;
use regex::Regex;

use archlens_core::model::{FlowSide, ReviewViewsData, Unknown};

use super::traversal::walk;
use super::{EdgeDelta, Nodes, RouteGraph, Start, edge_on, source};

const SPACE: &str =
    r"[\t-\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]";

static WORKER_LABEL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^| ← |^Return )new ((?:Shared)?Worker)$").expect("a fixed pattern")
});

/// The constructor in a parsed operation, with at most a simple assignment or return before it.
static WORKER_LAUNCH: LazyLock<Regex> = LazyLock::new(|| {
    // Both quoted forms are spelled out: the path holds neither quote, and there is no `\k` here.
    let pattern = r#"^(?<prefix>return_+|(?:[0-9A-Za-z_$]+\.)*[0-9A-Za-z_$]+_*=_*)?(?<launch>new_+(?:Shared)?Worker_*\(_*)new_+URL_*\(_*(?:"(?<double>\.{1,2}/[^"'\\?#]+)"|'(?<single>\.{1,2}/[^"'\\?#]+)')_*,_*import\.meta\.url_*\)"#
        .replace("_+", &format!("{SPACE}+"))
        .replace("_*", &format!("{SPACE}*"));
    Regex::new(&pattern).expect("a fixed pattern")
});

/// The Worker URL launches of operations, by the file and line of the constructor.
fn captured_worker_operations(
    data: &ReviewViewsData,
    side: FlowSide,
) -> HashMap<(&str, u32), Vec<(&str, &str)>> {
    let mut launches: HashMap<(&str, u32), Vec<(&str, &str)>> = HashMap::new();
    let unresolved: HashSet<(&str, u32, &str)> = unknowns(data, side)
        .iter()
        .filter(|gap| gap.kind == "unresolved-call")
        .map(|gap| (gap.file.as_str(), gap.line, gap.detail.as_str()))
        .collect();
    let Some(decisions) = &data.decisions else {
        return launches;
    };
    let functions = match side {
        FlowSide::Base => &decisions.base.functions,
        FlowSide::Head => &decisions.head.functions,
    };
    let lines = |text: &str| u32::try_from(text.matches('\n').count()).unwrap_or(u32::MAX);
    for function in functions.values() {
        for op in &function.operations {
            if op.kind != "construct" || op.target_id.as_deref().is_some_and(|t| !t.is_empty()) {
                continue;
            }
            let Some(name) = WORKER_LABEL.captures(&op.label).and_then(|c| c.get(1)) else {
                continue;
            };
            let Some(parts) = WORKER_LAUNCH.captures(&op.text) else {
                continue;
            };
            let Some(path) = parts.name("double").or_else(|| parts.name("single")) else {
                continue;
            };
            let file = op.location.file.as_str();
            let prefix = parts.name("prefix").map_or("", |m| m.as_str());
            let line = op.location.line.saturating_add(lines(prefix));
            let url_line = line.saturating_add(lines(&parts["launch"]));
            if !unresolved.contains(&(file, line, name.as_str()))
                || !unresolved.contains(&(file, url_line, "URL"))
            {
                continue;
            }
            launches
                .entry((file, line))
                .or_default()
                .push((function.id.as_str(), path.as_str()));
        }
    }
    launches
}

fn unknowns(data: &ReviewViewsData, side: FlowSide) -> &[Unknown] {
    match side {
        FlowSide::Base => &data.review.unknowns.base,
        FlowSide::Head => &data.review.unknowns.head,
    }
}

/// The repository path `new URL(specifier, new URL(from, root))` names under `root`, still
/// percent-encoded; `Ok(None)` when it leaves the root, `Err` when either path is not a valid URL.
pub(super) fn worker_file(specifier: &str, from: &str) -> Result<Option<String>, String> {
    const ROOT: &str = "https://capture.invalid/files/";
    let root = url::Url::parse(ROOT).map_err(|e| format!("Invalid capture URL root: {e}"))?;
    let base = root
        .join(from)
        .map_err(|e| format!("Invalid worker URL base {from:?}: {e}"))?;
    let target = base
        .join(specifier)
        .map_err(|e| format!("Invalid worker URL {specifier:?} relative to {from:?}: {e}"))?;
    Ok(target.as_str().strip_prefix(ROOT).map(str::to_string))
}

struct WorkerEntry<'a> {
    owner: &'a str,
    file: String,
}

fn worker_entries<'a>(
    data: &'a ReviewViewsData,
    side: FlowSide,
    touched: &HashSet<&str>,
) -> Result<Vec<WorkerEntry<'a>>, String> {
    let gaps: Vec<&Unknown> = unknowns(data, side)
        .iter()
        .filter(|gap| {
            gap.kind == "dynamic-boundary"
                && (gap.detail.starts_with("Worker —") || gap.detail.starts_with("SharedWorker —"))
        })
        .collect();
    // Earlier reports keep parsed operation blocks but no Worker URL on the gap itself.
    let launches = gaps
        .iter()
        .any(|gap| gap.worker_entry.is_none())
        .then(|| captured_worker_operations(data, side));
    let mut sites: HashMap<(&str, u32), usize> = HashMap::new();
    for gap in &gaps {
        *sites.entry((gap.file.as_str(), gap.line)).or_default() += 1;
    }
    let mut out = Vec::new();
    for gap in gaps {
        let site = (gap.file.as_str(), gap.line);
        let (owner, specifier) = match &gap.worker_entry {
            Some(entry) => {
                let Some(entry) = entry.as_ref() else {
                    continue;
                };
                (entry.owner.as_str(), entry.specifier.as_str())
            }
            None => {
                let Some(options) = launches.as_ref().and_then(|l| l.get(&site)) else {
                    continue;
                };
                let [only] = options.as_slice() else {
                    continue;
                };
                if sites[&site] != 1 {
                    continue;
                }
                *only
            }
        };
        let Some(file) = worker_file(specifier, &gap.file)? else {
            continue;
        };
        if touched.contains(file.as_str()) {
            out.push(WorkerEntry { owner, file });
        }
    }
    Ok(out)
}

pub(super) fn worker_starts<'a>(
    data: &'a ReviewViewsData,
    nodes: &Nodes<'a>,
    edges: &[&'a EdgeDelta],
    graph: &RouteGraph<'a>,
    side: FlowSide,
    touched: &HashSet<&str>,
) -> Result<IndexMap<&'a str, Start<'a>>, String> {
    let file_ids: HashMap<&str, &str> = nodes
        .iter()
        .filter_map(|(&id, n)| Some((crate::anchors::side_node(n, side)?, id)))
        .filter(|(s, _)| s.kind == "file")
        .map(|(s, id)| (s.file.as_str(), id))
        .collect();
    let mut starts = IndexMap::new();
    for entry in worker_entries(data, side, touched)? {
        let Some(&file_id) = file_ids.get(entry.file.as_str()) else {
            continue;
        };
        if source(nodes, entry.owner, side).is_none() {
            continue;
        }
        let constructions = edges.iter().filter(|edge| {
            edge.edge.kind == "construct"
                && edge_on(edge, side)
                    .and_then(|e| e.evidence.first())
                    .is_some_and(|site| site.file == entry.file)
                && source(nodes, &edge.edge.target, side).is_some_and(|t| t.file != entry.file)
                && edge.status != "unchanged"
        });
        let mut scope: Vec<&str> = walk(graph, file_id).into_keys().collect();
        scope.extend(constructions.flat_map(|e| [e.edge.source.as_str(), e.edge.target.as_str()]));
        starts.insert(entry.owner, Start { file_id, scope });
    }
    Ok(starts)
}
