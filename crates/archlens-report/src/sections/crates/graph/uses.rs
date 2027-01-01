use super::cargo::{Cargo, presence_words};
use super::spec::{
    CrateCheck, Groups, ids, joined_markers, marker_of_spec, matching_uses, positive_integer,
    text_of,
};
use archlens_core::{ReviewViewsData, js, rust_use_key};
use archlens_report_model::doc::{Raw, RawMap};
use archlens_report_model::js_raw::js_string;
use archlens_report_model::records::FlowSide;
use archlens_report_model::sections::CrateMarker;
use indexmap::IndexSet;
use std::collections::HashSet;

fn check_modules<'a, C: CrateCheck>(
    c: &mut C,
    f: &Cargo<'_>,
    spec: &'a RawMap,
    drawn: &IndexSet<&'a str>,
) -> (IndexSet<&'a str>, Vec<&'a str>) {
    let mut drawn_module_ids: IndexSet<&'a str> = IndexSet::new();
    let mut valid_modules: Vec<&'a str> = Vec::new();
    for entry in c.list(spec, "modules") {
        let module = entry.as_map().and_then(|map| {
            let id = text_of(map, "id").filter(|id| !js::js_trim(id).is_empty())?;
            Some((map, id))
        });
        let Some((map, id)) = module else {
            c.bad(
                "crates",
                "each module entry must be a mapping with a nonempty id",
            );
            continue;
        };
        let what = format!("module {id}");
        c.unknown("module", map, &what);
        if !drawn_module_ids.insert(id) {
            c.bad(&what, "appears twice in modules");
            continue;
        }
        let Some(marker) = marker_of_spec(map) else {
            c.bad(
                &what,
                format!("marker must be {} or absent", joined_markers()),
            );
            continue;
        };
        let side = if marker == CrateMarker::Removed {
            FlowSide::Base
        } else {
            FlowSide::Head
        };
        c.caption(map.get("caption"), side, &what);
        let (Some(module), Some(actual)) = (f.module(id), f.module_marker_of(id)) else {
            c.bad(&what, "no such module exists at either side");
            continue;
        };
        if actual != marker.as_str() {
            let got = [0, 1].map(|i| f.modules[i].contains_key(id));
            c.bad(
                &what,
                format!(
                    "marked {}, but the diff says {actual} ({})",
                    marker.as_str(),
                    presence_words(got)
                ),
            );
        }
        if !drawn.contains(module.crate_id.as_str()) {
            c.bad(
                &what,
                format!(
                    "owning crate {} must be drawn in crates (not collapsed in a group)",
                    module.crate_id
                ),
            );
        }
        valid_modules.push(id);
    }
    (drawn_module_ids, valid_modules)
}

fn check_drawn_uses<'a, C: CrateCheck>(
    c: &mut C,
    f: &Cargo<'_>,
    spec: &'a RawMap,
    drawn: &IndexSet<&'a str>,
    drawn_module_ids: &IndexSet<&'a str>,
    covered_use_keys: &mut HashSet<String>,
) -> HashSet<&'a str> {
    let raw_uses = c.list(spec, "uses");
    let use_endpoints: HashSet<&str> = drawn.iter().chain(drawn_module_ids).copied().collect();
    let mut drawn_use_endpoints: HashSet<&str> = HashSet::new();
    for entry in raw_uses {
        let used = entry
            .as_map()
            .and_then(|map| Some((map, text_of(map, "from")?, text_of(map, "to")?)));
        let Some((u, from, to)) = used else {
            c.bad(
                "crates",
                "each use entry must be a mapping with from and to",
            );
            continue;
        };
        let what = format!("use {from} → {to}");
        c.unknown("use", u, &what);
        let Some(marker) = marker_of_spec(u) else {
            c.bad(
                &what,
                format!("marker must be {} or absent", joined_markers()),
            );
            continue;
        };
        if u.get("path").is_some_and(|p| p.as_str().is_none()) {
            c.bad(&what, "path must be a string");
            continue;
        }
        if u.get("file").is_some_and(|p| p.as_str().is_none()) {
            c.bad(&what, "file must be a string");
            continue;
        }
        let line = u.get("line");
        if line.is_some() && positive_integer(line).is_none() {
            c.bad(&what, "line must be a positive integer");
            continue;
        }
        if line.is_some() && u.get("file").is_none() {
            c.bad(&what, "line requires file");
            continue;
        }
        let side = if marker == CrateMarker::Removed {
            FlowSide::Base
        } else {
            FlowSide::Head
        };
        c.caption(u.get("caption"), side, &what);
        let mut ends_ok = true;
        for end in [from, to] {
            if !use_endpoints.contains(end) {
                c.bad(&what, format!("{end} is not a drawn module or crate"));
                ends_ok = false;
            }
        }
        if !ends_ok {
            continue;
        }
        drawn_use_endpoints.extend([from, to]);

        let any_base = matching_uses(u, drawn_module_ids, f.side_uses(FlowSide::Base));
        let any_head = matching_uses(u, drawn_module_ids, f.side_uses(FlowSide::Head));
        if any_base.is_empty() && any_head.is_empty() {
            c.bad(&what, "no matching resolved use edge exists at either side");
            continue;
        }
        let at_marked_side = (marker != CrateMarker::Added && !any_base.is_empty())
            || (marker != CrateMarker::Removed && !any_head.is_empty());
        if (u.get("file").is_some() || line.is_some()) && !at_marked_side {
            let shown = line.map_or_else(String::new, |l| js_string(Some(l)));
            c.bad(
                &what,
                format!(
                    "no matching resolved use edge at {}:{shown}",
                    js_string(u.get("file"))
                ),
            );
        }
        let keys: IndexSet<String> = any_base
            .iter()
            .chain(&any_head)
            .map(|x| rust_use_key(x))
            .collect();
        let actuals: Vec<_> = keys.iter().map(|k| f.use_marker_of(k)).collect();
        let actual = if actuals.iter().all(|a| *a == actuals[0]) {
            actuals[0]
        } else {
            Some("modified")
        };
        if actual != Some(marker.as_str()) {
            c.bad(
                &what,
                format!(
                    "marked {}, but the diff says {}",
                    marker.as_str(),
                    actual.unwrap_or("undefined")
                ),
            );
        }
        covered_use_keys.extend(keys);
    }
    drawn_use_endpoints
}

fn check_changed_modules<C: CrateCheck>(
    c: &mut C,
    f: &Cargo<'_>,
    data: &ReviewViewsData,
    valid_modules: &[&str],
    drawn_use_endpoints: &HashSet<&str>,
) {
    // Drawn modules may only appear where a change touches them or a drawn `use` edge connects them.
    let changed_files: HashSet<&str> = data
        .artifacts
        .iter()
        .filter(|a| a.status != "unchanged" && a.status != "unknown")
        .flat_map(|a| {
            let previous = a.previous_path.as_deref().filter(|p| !p.is_empty());
            [Some(a.path.as_str()), previous].into_iter().flatten()
        })
        .collect();
    let use_change_modules: HashSet<&str> = f
        .use_changes
        .values()
        .filter_map(|change| change.head.as_ref().or(change.base.as_ref()))
        .flat_map(|u| [u.from.as_str(), u.to.as_str()])
        .collect();
    for id in valid_modules {
        let touched = f.module_changes.contains_key(id)
            || f.module(id)
                .is_some_and(|m| changed_files.contains(m.file.as_str()))
            || use_change_modules.contains(id)
            || drawn_use_endpoints.contains(id);
        if !touched {
            c.bad(
                &format!("module {id}"),
                "is untouched by the change and has no drawn use edge",
            );
        }
    }
}

fn check_changed_use_coverage<'a, C: CrateCheck>(
    c: &mut C,
    f: &Cargo<'_>,
    spec: &RawMap,
    groups: &Groups<'a>,
    valid_edges: &[(&'a str, &'a str)],
    covered_use_keys: &HashSet<String>,
) {
    // Every changed use edge behind a drawn crate edge must be surfaced via `uses` or `evidence`;
    // test-only ones only on request.
    let require_tests = spec.get("testUses").is_some_and(Raw::truthy);
    for (from, to) in valid_edges {
        let from_ids = ids(groups, from);
        let to_ids = ids(groups, to);
        let what = format!("edge {from} → {to}");
        let mut skipped = Vec::new();
        for change in f.use_changes.values() {
            let Some(u) = change.head.as_ref().or(change.base.as_ref()) else {
                continue;
            };
            if !from_ids.contains(&u.from_crate.as_str())
                || !to_ids.contains(&u.to_crate.as_str())
                || covered_use_keys.contains(&change.key)
            {
                continue;
            }
            let test_only = [
                (FlowSide::Base, &change.base),
                (FlowSide::Head, &change.head),
            ]
            .into_iter()
            .all(|(side, edge)| edge.as_ref().is_none_or(|e| f.is_test_use(side, e)));
            let at = format!("{}:{}", u.anchor.file, u.anchor.line);
            if !require_tests && test_only {
                skipped.push(at);
            } else {
                c.bad(
                    &what,
                    format!(
                        "changed use edge {} ({} at {at}) is hidden behind drawn crate edge",
                        change.key, change.change
                    ),
                );
            }
        }
        if !skipped.is_empty() {
            c.warn(
                &what,
                &format!(
                    "{} changed test-only use edge(s) not checked (set crates.testUses: true to require them): {}{}",
                    skipped.len(),
                    skipped[..skipped.len().min(5)].join(", "),
                    if skipped.len() > 5 { ", …" } else { "" }
                ),
            );
        }
    }
}

pub(super) struct DrawnGraph<'g, 'a> {
    pub(super) groups: &'g Groups<'a>,
    pub(super) valid_edges: &'g [(&'a str, &'a str)],
    pub(super) drawn: &'g IndexSet<&'a str>,
}

pub(super) fn check_uses<'a, C: CrateCheck>(
    c: &mut C,
    f: &Cargo<'_>,
    data: &ReviewViewsData,
    spec: &'a RawMap,
    graph: &DrawnGraph<'_, 'a>,
    covered_use_keys: &mut HashSet<String>,
) {
    let (drawn_module_ids, valid_modules) = check_modules(c, f, spec, graph.drawn);
    let drawn_use_endpoints =
        check_drawn_uses(c, f, spec, graph.drawn, &drawn_module_ids, covered_use_keys);
    check_changed_modules(c, f, data, &valid_modules, &drawn_use_endpoints);
    check_changed_use_coverage(
        c,
        f,
        spec,
        graph.groups,
        graph.valid_edges,
        covered_use_keys,
    );
}
