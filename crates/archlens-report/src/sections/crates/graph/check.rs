use super::cargo::{Cargo, keys_of_kind, presence_words};
use super::spec::{CrateCheck, Group, Groups, group_of, items, non_null, text_of, want};
use crate::check_host::CheckHost;
use archlens_core::{ReviewViewsData, js};
use archlens_report_model::doc::{Raw, RawMap, ReportFileError};
use archlens_report_model::js_raw::{includes, js_string};
use archlens_report_model::records::FlowSide;
use archlens_report_model::sections::CrateNodeMarker;
use indexmap::{IndexMap, IndexSet};
use std::collections::HashSet;

struct Check<'h> {
    host: &'h mut dyn CheckHost,
    /// Failures that withhold the final pass; unknown keys do not count.
    failures: usize,
}

impl Check<'_> {
    fn bad(&mut self, what: &str, message: impl AsRef<str>) {
        self.failures += 1;
        self.host.fail(what, message.as_ref());
    }

    fn unknown(&mut self, kind: &str, map: &RawMap, what: &str) {
        for (key, _) in map.iter() {
            if !keys_of_kind(kind).contains(&key) {
                self.host
                    .fail(what, &format!("key \"{key}\" is not a {kind} field"));
            }
        }
    }

    fn caption(&mut self, text: Option<&Raw>, side: FlowSide, what: &str) {
        if text.is_some() {
            self.host.caption_refs(text, side, what);
        }
    }

    /// The items of an optional list; anything else present is reported.
    fn list<'a>(&mut self, spec: &'a RawMap, key: &str) -> &'a [Raw] {
        match spec.get(key) {
            None => &[],
            Some(Raw::List(list)) => &list.items,
            Some(_) => {
                self.bad("crates", format!("{key} must be a list"));
                &[]
            }
        }
    }
}

impl CrateCheck for Check<'_> {
    fn bad<M: AsRef<str>>(&mut self, what: &str, message: M) {
        Check::bad(self, what, message);
    }

    fn unknown(&mut self, kind: &str, map: &RawMap, what: &str) {
        Check::unknown(self, kind, map, what);
    }

    fn caption(&mut self, text: Option<&Raw>, side: FlowSide, what: &str) {
        Check::caption(self, text, side, what);
    }

    fn list<'a>(&mut self, spec: &'a RawMap, key: &str) -> &'a [Raw] {
        Check::list(self, spec, key)
    }

    fn warn(&mut self, what: &str, message: &str) {
        self.host.warn(what, message);
    }
}

fn marker_side(marker: Option<&Raw>) -> FlowSide {
    if marker.and_then(Raw::as_str) == Some("removed") {
        FlowSide::Base
    } else {
        FlowSide::Head
    }
}
fn place(c: &mut Check<'_>, placed: &mut IndexMap<String, String>, id: &str, at: &str) {
    match placed.get(id) {
        Some(first) => {
            let message = format!("appears twice: {first} and {at}");
            c.bad(&format!("crate {id}"), message);
        }
        None => {
            placed.insert(id.to_string(), at.to_string());
        }
    }
}

fn check_drawn_crates<'a>(
    c: &mut Check<'_>,
    f: &Cargo<'_>,
    crate_list: &'a [Raw],
    placed: &mut IndexMap<String, String>,
) -> IndexSet<&'a str> {
    let mut drawn: IndexSet<&'a str> = IndexSet::new();
    for entry in crate_list {
        let Some(map) = entry.as_map() else {
            c.bad(
                "crates",
                "each crate entry must be a mapping with a nonempty id",
            );
            continue;
        };
        let id = text_of(map, "id");
        drawn.extend(id);
        let Some(id) = id.filter(|id| !js::js_trim(id).is_empty()) else {
            c.bad(
                "crates",
                "each crate entry must be a mapping with a nonempty id",
            );
            continue;
        };
        let what = format!("crate {id}");
        c.unknown("crate", map, &what);
        c.caption(map.get("caption"), marker_side(map.get("marker")), &what);
        place(c, placed, id, "drawn");
        let marker = match non_null(map, "marker") {
            None => Some(CrateNodeMarker::Unchanged),
            Some(value) => value.as_str().and_then(CrateNodeMarker::from_name),
        };
        let Some(marker) = marker else {
            let allowed: Vec<_> = CrateNodeMarker::ALL.iter().map(|m| m.as_str()).collect();
            c.bad(
                &what,
                format!("marker must be {} or absent", allowed.join("/")),
            );
            continue;
        };
        let got = f.presence(Some(id));
        if got != want(marker.as_str()) {
            c.bad(
                &what,
                format!(
                    "marked {}, but the crate is {}",
                    marker.as_str(),
                    presence_words(got)
                ),
            );
        }
    }
    drawn
}

fn check_groups<'a>(
    c: &mut Check<'_>,
    f: &Cargo<'_>,
    spec: &'a RawMap,
    placed: &mut IndexMap<String, String>,
    drawn: &IndexSet<&'a str>,
) -> (Vec<Group<'a>>, Groups<'a>, IndexSet<&'a str>) {
    let mut valid_groups: Vec<Group> = Vec::new();
    let mut seen_group_ids = HashSet::new();
    for entry in c.list(spec, "groups") {
        let named = entry.as_map().and_then(|map| {
            let id = text_of(map, "id").filter(|id| !js::js_trim(id).is_empty())?;
            Some((map, id, text_of(map, "label")?))
        });
        let Some((map, id, label)) = named else {
            c.bad(
                "crates",
                "each group must be a mapping with id, label and members",
            );
            continue;
        };
        let what = format!("group {id}");
        c.unknown("group", map, &what);
        if !seen_group_ids.insert(id) {
            c.bad(&what, format!("duplicate group id {id}"));
        }
        let members = items(map, "members");
        if members.is_empty() || members.iter().any(|m| m.as_str().is_none_or(str::is_empty)) {
            c.bad(&what, "members must be a nonempty list of crate ids");
            continue;
        }
        let group = group_of(map);
        let digits =
            &label[..label.len() - label.trim_start_matches(|d: char| d.is_ascii_digit()).len()];
        let bounded = label[digits.len()..]
            .chars()
            .next()
            .is_none_or(|next| !(next.is_ascii_alphanumeric() || next == '_'));
        if !digits.is_empty()
            && bounded
            && digits.parse::<f64>().ok() != Some(group.members.len() as f64)
        {
            c.bad(
                &what,
                format!(
                    "label \"{label}\" says {digits}, but the group has {} members",
                    group.members.len()
                ),
            );
        }
        for member in &group.members {
            place(c, placed, member, &what);
            let got = f.presence(Some(member));
            if got != [true, true] {
                c.bad(
                    &what,
                    format!(
                        "member {member} is {}, not a crate at both sides",
                        presence_words(got)
                    ),
                );
            }
        }
        valid_groups.push(group);
    }
    let groups: Groups = valid_groups.iter().map(|g| (g.id, g.clone())).collect();
    for id in f.all_crates() {
        if !placed.contains_key(id) {
            c.bad(&format!("crate {id}"), "is neither drawn nor in a group");
        }
    }
    for id in groups.keys() {
        if drawn.contains(id) {
            c.bad(
                &format!("group {id}"),
                "group id collides with a drawn crate id",
            );
        }
    }
    let node_ids: IndexSet<&str> = drawn.iter().chain(groups.keys()).copied().collect();
    (valid_groups, groups, node_ids)
}

fn check_bands(c: &mut Check<'_>, spec: &RawMap, node_ids: &IndexSet<&str>) {
    let mut banded: Vec<&Raw> = Vec::new();
    for entry in c.list(spec, "bands") {
        let band = entry.as_map().and_then(|map| {
            Some((
                map,
                text_of(map, "label")?,
                &map.get("members")?.as_list()?.items,
            ))
        });
        let Some((map, label, members)) = band else {
            c.bad(
                "crates",
                "each band must be a mapping with label and members",
            );
            continue;
        };
        let what = format!("band {label}");
        c.unknown("band", map, &what);
        for member in members {
            let shown = js_string(Some(member));
            if !member.as_str().is_some_and(|m| node_ids.contains(m)) {
                c.bad(&what, format!("{shown} is not a drawn crate or group"));
            }
            if includes(banded.iter().map(|b| Some(*b)), Some(member)) {
                c.bad(&what, format!("{shown} is already in another band"));
            }
            banded.push(member);
        }
    }
}

// @topic [report-claim-checking, rust-cargo-analysis]
pub fn check_crates(
    spec: &Raw,
    data: &ReviewViewsData,
    host: &mut dyn CheckHost,
) -> Result<(), ReportFileError> {
    let mut c = Check { host, failures: 0 };
    let Some((spec, crate_list)) = spec
        .as_map()
        .and_then(|m| Some((m, &m.get("crates")?.as_list()?.items)))
    else {
        c.host
            .fail("crates", "crates must be a mapping with a crates list");
        return Ok(());
    };
    c.unknown("crates", spec, "crates");
    if spec.get("testUses").is_some_and(|v| v.as_bool().is_none()) {
        c.host.fail("crates", "testUses must be true or false");
        return Ok(());
    }
    c.caption(spec.get("title"), FlowSide::Head, "crates");
    c.caption(spec.get("caption"), FlowSide::Head, "crates");
    let f = Cargo::new(data)?;
    if data.rust.is_none() {
        c.host
            .fail("crates", "no Cargo workspace captured at either revision");
        return Ok(());
    }

    let mut placed: IndexMap<String, String> = IndexMap::new();
    let drawn = check_drawn_crates(&mut c, &f, crate_list, &mut placed);
    let (valid_groups, groups, node_ids) = check_groups(&mut c, &f, spec, &mut placed, &drawn);
    check_bands(&mut c, spec, &node_ids);
    let (drawn_keys, valid_edges, mut covered_use_keys) =
        super::edges::check_edges(&mut c, &f, spec, &groups, &valid_groups, &node_ids, &drawn);
    let drawn_graph = super::uses::DrawnGraph {
        groups: &groups,
        valid_edges: &valid_edges,
        drawn: &drawn,
    };
    super::uses::check_uses(&mut c, &f, data, spec, &drawn_graph, &mut covered_use_keys);
    super::paths::check_paths(&mut c, &f, spec, &groups);
    if c.failures == 0 {
        c.host.pass(
            "crates",
            &format!(
                "{} crates drawn, {} drawn edges standing for {} parsed edges, {} change(s) all drawn, {} module(s) drawn, {} use(s) drawn, {} path claim(s) hold",
                crate_list.len(),
                items(spec, "edges").len(),
                drawn_keys.len(),
                f.changes.len(),
                items(spec, "modules").len(),
                items(spec, "uses").len(),
                items(spec, "paths").len()
            ),
        );
    }
    Ok(())
}
