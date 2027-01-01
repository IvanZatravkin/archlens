use super::cargo::{Cargo, DEP_KINDS, presence_words};
use super::spec::{CrateCheck, Group, Groups, joined_markers, keys_of, marker_of_spec, text_of};
use archlens_report_model::doc::RawMap;
use archlens_report_model::records::FlowSide;
use archlens_report_model::sections::CrateMarker;
use indexmap::IndexSet;
use std::collections::HashSet;

pub(super) fn check_edges<'a, C: CrateCheck>(
    c: &mut C,
    f: &Cargo<'_>,
    spec: &'a RawMap,
    groups: &Groups<'a>,
    valid_groups: &[Group<'a>],
    node_ids: &IndexSet<&'a str>,
    drawn: &IndexSet<&'a str>,
) -> (IndexSet<String>, Vec<(&'a str, &'a str)>, HashSet<String>) {
    let mut drawn_keys: IndexSet<String> = IndexSet::new();
    let mut covered_use_keys: HashSet<String> = HashSet::new();
    let mut valid_edges: Vec<(&str, &str)> = Vec::new();
    for entry in c.list(spec, "edges") {
        let edge = entry
            .as_map()
            .and_then(|map| Some((map, text_of(map, "from")?, text_of(map, "to")?)));
        let Some((map, from, to)) = edge else {
            c.bad("crates", "each edge must be a mapping with from and to");
            continue;
        };
        let what = format!("edge {from} → {to}");
        c.unknown("edge", map, &what);
        let Some(marker) = marker_of_spec(map) else {
            c.bad(
                &what,
                format!("marker must be {} or absent", joined_markers()),
            );
            continue;
        };
        if map
            .get("kind")
            .is_some_and(|k| !k.as_str().is_some_and(|k| DEP_KINDS.contains(&k)))
        {
            c.bad(
                &what,
                format!("kind must be {} or absent", DEP_KINDS.join("/")),
            );
            continue;
        }
        if map.get("platform").is_some_and(|p| p.as_str().is_none()) {
            c.bad(&what, "platform must be a string");
            continue;
        }
        let side = if marker == CrateMarker::Removed {
            FlowSide::Base
        } else {
            FlowSide::Head
        };
        c.caption(map.get("caption"), side, &what);
        let mut ends_ok = true;
        for end in [from, to] {
            if !node_ids.contains(end) {
                c.bad(&what, format!("{end} is not a drawn crate or group"));
                ends_ok = false;
            }
        }
        if ends_ok {
            valid_edges.push((from, to));
            for key in keys_of(groups, map) {
                let marked = marker.as_str();
                match f.marker_of(&key) {
                    None => c.bad(
                        &what,
                        format!(
                            "{key} is marked {marked}, but no such dependency exists at either side"
                        ),
                    ),
                    Some(actual) if actual != marked => {
                        let got = [0, 1].map(|i| f.edges[i].contains_key(&key));
                        c.bad(
                            &what,
                            format!(
                                "{key} is marked {marked}, but the diff says {actual} ({})",
                                presence_words(got)
                            ),
                        );
                    }
                    Some(_) => {}
                }
                drawn_keys.insert(key);
            }
        }
        if let Some(evidence) = map.get("evidence") {
            super::paths::check_evidence(
                c,
                f,
                (from, to),
                marker,
                evidence,
                groups,
                &mut covered_use_keys,
            );
        }
    }
    check_edge_changes(c, f, valid_groups, &drawn_keys, drawn);
    (drawn_keys, valid_edges, covered_use_keys)
}

fn check_edge_changes<C: CrateCheck>(
    c: &mut C,
    f: &Cargo<'_>,
    valid_groups: &[Group<'_>],
    drawn_keys: &IndexSet<String>,
    drawn: &IndexSet<&str>,
) {
    for change in f.changes.values() {
        let Some(edge) = change.head.as_ref().or(change.base.as_ref()) else {
            continue;
        };
        let hidden: Vec<&str> = valid_groups
            .iter()
            .filter(|g| {
                g.members.contains(&edge.from.as_str()) || g.members.contains(&edge.to.as_str())
            })
            .map(|g| g.id)
            .collect();
        let (key, kind) = (&change.key, &change.change);
        if !hidden.is_empty() {
            c.bad(
                "crates",
                format!(
                    "changed edge {key} ({kind}) is hidden inside group {}",
                    hidden.join(", ")
                ),
            );
        } else if !drawn_keys.contains(key) {
            c.bad(
                "crates",
                format!("changed edge {key} ({kind}) is not drawn"),
            );
        }
    }
    for id in f.all_crates() {
        let [base, head] = f.presence(Some(id));
        if base != head && !drawn.contains(id) {
            let kind = if head { "added" } else { "removed" };
            c.bad(&format!("crate {id}"), format!("{kind} crate is not drawn"));
        }
    }
}
