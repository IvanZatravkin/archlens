use indexmap::{IndexMap, IndexSet};

use archlens_core::js::math_round;
use archlens_core::runtime::model::{
    RuntimeDeltaFolderFact, RuntimeDeltaRouteFact, RuntimeDeltaThreshold, RuntimeFacts,
    RuntimeFolderFact, RuntimeRouteFact,
};

use super::{changed, classify_share_delta, cmp_ci, descending, rel_pct};

fn round_share4(v: f64) -> f64 {
    math_round(v * 10_000.0) / 10_000.0
}

fn verdict_rank(verdict: &str) -> u8 {
    u8::from(!changed(verdict))
}

pub(super) fn snapshot_routes(head: &RuntimeFacts) -> Vec<RuntimeDeltaRouteFact> {
    let mut routes: Vec<RuntimeDeltaRouteFact> = head
        .routes
        .iter()
        .map(|r| RuntimeDeltaRouteFact {
            caller_folder: r.caller_folder.clone(),
            callee_folder: r.callee_folder.clone(),
            presence: "snapshot".to_string(),
            verdict: "snapshot".to_string(),
            base_share: None,
            head_share: r.share,
            share_delta: None,
            base_union_ms: None,
            head_union_ms: r.union_ms,
            base_calls: None,
            head_calls: r.calls,
            no_import: r.no_import,
        })
        .collect();
    routes.sort_by(|a, b| {
        descending(a.head_share, b.head_share)
            .then_with(|| descending(a.head_union_ms, b.head_union_ms))
            .then_with(|| cmp_ci(&a.caller_folder, &b.caller_folder))
            .then_with(|| cmp_ci(&a.callee_folder, &b.callee_folder))
    });
    routes
}

fn is_active(f: &RuntimeFolderFact) -> bool {
    f.self_ms > 0.0 || f.stack_ms.unwrap_or(0.0) > 0.0
}

pub(super) fn snapshot_folders(head: &RuntimeFacts) -> Vec<RuntimeDeltaFolderFact> {
    let mut folders: Vec<RuntimeDeltaFolderFact> = head
        .folders
        .iter()
        .filter(|f| is_active(f))
        .map(|f| RuntimeDeltaFolderFact {
            folder: f.folder.clone(),
            presence: "snapshot".to_string(),
            verdict: "snapshot".to_string(),
            base_self_share: None,
            head_self_share: f.self_share,
            self_share_delta: None,
            base_self_ms: None,
            head_self_ms: f.self_ms,
            base_stack_share: f.stack_share.map(|_| None),
            head_stack_share: f.stack_share,
            stack_share_delta: f.stack_share.map(|_| None),
            base_calls: None,
            head_calls: f.calls.flatten(),
        })
        .collect();
    folders.sort_by(|a, b| {
        descending(a.head_self_share, b.head_self_share)
            .then_with(|| descending(a.head_self_ms, b.head_self_ms))
            .then_with(|| cmp_ci(&a.folder, &b.folder))
    });
    folders
}

fn presence(base: bool, head: bool) -> String {
    match (base, head) {
        (true, true) => "both",
        (_, true) => "new",
        _ => "gone",
    }
    .to_string()
}

pub(super) fn compared_routes(
    base: &RuntimeFacts,
    head: &RuntimeFacts,
    threshold: &RuntimeDeltaThreshold,
) -> Vec<RuntimeDeltaRouteFact> {
    let by_key = |facts: &'_ RuntimeFacts| -> IndexMap<String, RuntimeRouteFact> {
        facts
            .routes
            .iter()
            .map(|r| {
                let key = format!("{}\0{}", r.caller_folder, r.callee_folder);
                (key, r.clone())
            })
            .collect()
    };
    let (base_routes, head_routes) = (by_key(base), by_key(head));
    let keys: IndexSet<&String> = base_routes.keys().chain(head_routes.keys()).collect();
    let mut routes: Vec<RuntimeDeltaRouteFact> = keys
        .into_iter()
        .filter_map(|key| {
            let b = base_routes.get(key);
            let h = head_routes.get(key);
            let reference = h.or(b)?;
            let base_share = b.map_or(0.0, |r| r.share);
            let head_share = h.map_or(0.0, |r| r.share);
            Some(RuntimeDeltaRouteFact {
                caller_folder: reference.caller_folder.clone(),
                callee_folder: reference.callee_folder.clone(),
                presence: presence(b.is_some(), h.is_some()),
                verdict: classify_share_delta(base_share, head_share, threshold).to_string(),
                base_share: Some(base_share),
                head_share,
                share_delta: Some(round_share4(head_share - base_share)),
                base_union_ms: Some(b.map_or(0.0, |r| r.union_ms)),
                head_union_ms: h.map_or(0.0, |r| r.union_ms),
                base_calls: b.and_then(|r| r.calls),
                head_calls: h.and_then(|r| r.calls),
                no_import: reference.no_import,
            })
        })
        .collect();
    let size = |r: &RuntimeDeltaRouteFact| r.share_delta.unwrap_or(0.0).abs();
    let peak = |r: &RuntimeDeltaRouteFact| r.base_share.unwrap_or(0.0).max(r.head_share);
    routes.sort_by(|a, b| {
        verdict_rank(&a.verdict)
            .cmp(&verdict_rank(&b.verdict))
            .then_with(|| descending(size(a), size(b)))
            .then_with(|| descending(peak(a), peak(b)))
            .then_with(|| cmp_ci(&a.caller_folder, &b.caller_folder))
            .then_with(|| cmp_ci(&a.callee_folder, &b.callee_folder))
    });
    routes
}

pub(super) fn compared_folders(
    base: &RuntimeFacts,
    head: &RuntimeFacts,
    threshold: &RuntimeDeltaThreshold,
) -> Vec<RuntimeDeltaFolderFact> {
    let by_name = |facts: &'_ RuntimeFacts| -> IndexMap<String, RuntimeFolderFact> {
        facts
            .folders
            .iter()
            .map(|f| (f.folder.clone(), f.clone()))
            .collect()
    };
    let (base_folders, head_folders) = (by_name(base), by_name(head));
    let active: IndexSet<&String> = base
        .folders
        .iter()
        .chain(&head.folders)
        .filter(|f| is_active(f))
        .map(|f| &f.folder)
        .collect();
    let mut folders: Vec<RuntimeDeltaFolderFact> = active
        .into_iter()
        .map(|folder| {
            let b = base_folders.get(folder);
            let h = head_folders.get(folder);
            let base_self_share = b.map_or(0.0, |f| f.self_share);
            let head_self_share = h.map_or(0.0, |f| f.self_share);
            let base_stack = b.and_then(|f| f.stack_share);
            let head_stack = h.and_then(|f| f.stack_share);
            let has_stack = base_stack.is_some() || head_stack.is_some();
            let (base_stack, head_stack) = (base_stack.unwrap_or(0.0), head_stack.unwrap_or(0.0));
            RuntimeDeltaFolderFact {
                folder: folder.clone(),
                presence: presence(b.is_some(), h.is_some()),
                verdict: classify_share_delta(base_self_share, head_self_share, threshold)
                    .to_string(),
                base_self_share: Some(base_self_share),
                head_self_share,
                self_share_delta: Some(round_share4(head_self_share - base_self_share)),
                base_self_ms: Some(b.map_or(0.0, |f| f.self_ms)),
                head_self_ms: h.map_or(0.0, |f| f.self_ms),
                base_stack_share: has_stack.then_some(Some(base_stack)),
                head_stack_share: has_stack.then_some(head_stack),
                stack_share_delta: has_stack.then(|| Some(round_share4(head_stack - base_stack))),
                base_calls: b.and_then(|f| f.calls.flatten()),
                head_calls: h.and_then(|f| f.calls.flatten()),
            }
        })
        .collect();
    let size = |f: &RuntimeDeltaFolderFact| f.self_share_delta.unwrap_or(0.0).abs();
    let peak = |f: &RuntimeDeltaFolderFact| f.base_self_share.unwrap_or(0.0).max(f.head_self_share);
    folders.sort_by(|a, b| {
        verdict_rank(&a.verdict)
            .cmp(&verdict_rank(&b.verdict))
            .then_with(|| descending(size(a), size(b)))
            .then_with(|| descending(peak(a), peak(b)))
            .then_with(|| cmp_ci(&a.folder, &b.folder))
    });
    folders
}

pub(super) fn claim_note(
    routes: &[RuntimeDeltaRouteFact],
    folders: &[RuntimeDeltaFolderFact],
    min_share_floor: f64,
) -> String {
    let above = |r: &RuntimeDeltaRouteFact| {
        r.base_share.unwrap_or(0.0).max(r.head_share) >= min_share_floor
    };
    let routes_where =
        |test: &dyn Fn(&RuntimeDeltaRouteFact) -> bool| routes.iter().filter(|r| test(r)).count();
    let hotter = routes_where(&|r| r.verdict == "hotter");
    let cooler = routes_where(&|r| r.verdict == "cooler");
    let new = routes_where(&|r| r.presence == "new" && above(r));
    let gone = routes_where(&|r| r.presence == "gone" && above(r));
    let small = routes_where(&|r| matches!(r.presence.as_str(), "new" | "gone") && !above(r));
    let hotter_folders = folders.iter().filter(|f| f.verdict == "hotter").count();
    let cooler_folders = folders.iter().filter(|f| f.verdict == "cooler").count();
    let has_change = [hotter, cooler, hotter_folders, cooler_folders, new, gone]
        .iter()
        .any(|&n| n > 0);
    let claim = if has_change {
        format!(
            "{hotter} hotter and {cooler} cooler routes ({new} new, {gone} gone); {hotter_folders} hotter and {cooler_folders} cooler folders"
        )
    } else {
        "no route or folder share changed beyond threshold".to_string()
    };
    if small > 0 {
        format!(
            "{claim}; {small} small routes (under {}) appeared or disappeared, within noise",
            rel_pct(min_share_floor)
        )
    } else {
        claim
    }
}
