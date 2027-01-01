use super::cargo::Cargo;
use super::spec::{
    CrateCheck, Groups, captured_line, ids, items, positive_integer, source_of, text_of,
};
use archlens_core::{RustEdge, js, rust_use_key};
use archlens_report_model::doc::{Raw, RawMap};
use archlens_report_model::js_raw::js_string;
use archlens_report_model::records::FlowSide;
use archlens_report_model::sections::CrateMarker;
use std::collections::HashSet;

pub(super) fn check_paths<'a, C: CrateCheck>(
    c: &mut C,
    f: &Cargo<'_>,
    spec: &'a RawMap,
    groups: &Groups<'a>,
) {
    for entry in c.list(spec, "paths") {
        let claim = entry
            .as_map()
            .and_then(|map| Some((map, text_of(map, "from")?, text_of(map, "to")?)));
        let Some((p, from, to)) = claim else {
            c.bad(
                "crates",
                "each path claim must be a mapping with side, from, to, through and caption",
            );
            continue;
        };
        let what = format!("path {from} → {to} at {}", js_string(p.get("side")));
        c.unknown("path", p, &what);
        let Some(side) = text_of(p, "side").and_then(side_of) else {
            c.bad(&what, "side must be base or head");
            continue;
        };
        if text_of(p, "caption").is_none_or(|t| js::js_trim(t).is_empty()) {
            c.bad(&what, "caption must be a nonempty string");
        } else {
            c.caption(p.get("caption"), side, &what);
        }
        if p.get("platform").is_some_and(|v| v.as_str().is_none()) {
            c.bad(&what, "platform must be a string");
            continue;
        }
        if p.get("features").is_some_and(|v| {
            v.as_list()
                .is_none_or(|l| l.items.iter().any(|x| x.as_str().is_none()))
        }) {
            c.bad(&what, "features must be a list of strings");
            continue;
        }
        let through = items(p, "through");
        if through.is_empty() || through.iter().any(|t| t.as_str().is_none_or(str::is_empty)) {
            c.bad(&what, "through must list at least one crate or group");
            continue;
        }
        let platform = text_of(p, "platform");
        let features: Vec<&str> = items(p, "features")
            .iter()
            .filter_map(Raw::as_str)
            .collect();
        for mid in through
            .iter()
            .filter_map(Raw::as_str)
            .flat_map(|t| ids(groups, t))
        {
            for (a, b) in [(from, mid), (mid, to)] {
                if !f
                    .side_edges(side)
                    .iter()
                    .any(|e| hop_holds(e, a, b, platform, &features))
                {
                    c.bad(
                        &what,
                        format!(
                            "no {} dependency {a} → {b} at {}",
                            hop_words(platform, &features),
                            side.as_str()
                        ),
                    );
                }
            }
        }
    }
}

pub(super) fn side_of(name: &str) -> Option<FlowSide> {
    match name {
        "base" => Some(FlowSide::Base),
        "head" => Some(FlowSide::Head),
        _ => None,
    }
}

/// A hop counts when it is a normal dependency whose platform and optional conditions the claim
/// names.
fn hop_holds(
    e: &RustEdge,
    from: &str,
    to: &str,
    platform: Option<&str>,
    features: &[&str],
) -> bool {
    e.from == from
        && e.to == to
        && e.dependency_kind == "normal"
        && e.platform
            .as_deref()
            .is_none_or(|p| p.is_empty() || Some(p) == platform)
        && e.optional.as_ref().is_none_or(|o| {
            o.features
                .iter()
                .any(|x| features.contains(&format!("{from}/{x}").as_str()))
        })
}

fn hop_words(platform: Option<&str>, features: &[&str]) -> String {
    let platform = match platform.filter(|p| !p.is_empty()) {
        Some(p) => format!("(any platform or {p})"),
        None => "(any platform)".into(),
    };
    let features = if features.is_empty() {
        "non-optional".into()
    } else {
        format!("with features {}", features.join(", "))
    };
    format!("normal {platform} {features}")
}

pub(super) fn check_evidence<'a, C: CrateCheck>(
    c: &mut C,
    f: &Cargo,
    (from, to): (&'a str, &'a str),
    marker: CrateMarker,
    evidence: &Raw,
    groups: &Groups<'a>,
    covered_use_keys: &mut HashSet<String>,
) {
    let what = format!("edge {from} → {to}");
    let spot = evidence.as_map().and_then(|map| {
        Some((
            map,
            text_of(map, "file")?,
            positive_integer(map.get("line"))?,
        ))
    });
    let Some((map, file, line)) = spot else {
        c.bad(
            &what,
            "evidence must specify file and positive integer line",
        );
        return;
    };
    c.unknown("evidence", map, &what);
    let side = match map.get("at") {
        None if marker == CrateMarker::Removed => FlowSide::Base,
        None => FlowSide::Head,
        Some(at) => match at.as_str().and_then(side_of) {
            Some(side) => side,
            None => {
                c.bad(
                    &what,
                    format!(
                        "evidence.at must be base or head (got {})",
                        js_string(Some(at))
                    ),
                );
                return;
            }
        },
    };
    let shown = js::number_to_string(line);
    let Some(text) = source_of(f.data, side, file).and_then(|t| captured_line(t, line)) else {
        c.bad(
            &what,
            format!(
                "evidence {file}:{shown} is not a captured line at {}",
                side.as_str()
            ),
        );
        return;
    };
    let from_ids = ids(groups, from);
    let to_ids = ids(groups, to);
    let hits: Vec<_> = f
        .side_uses(side)
        .iter()
        .filter(|u| {
            u.anchor.file == file
                && f64::from(u.anchor.line) == line
                && from_ids.contains(&u.from_crate.as_str())
                && to_ids.contains(&u.to_crate.as_str())
        })
        .collect();
    if hits.is_empty() {
        c.bad(
            &what,
            format!(
                "evidence {file}:{shown} at {} does not resolve to a use edge from {from} to {to}: \"{}\"",
                side.as_str(),
                js::js_trim(text)
            ),
        );
        return;
    }
    covered_use_keys.extend(hits.iter().map(|u| rust_use_key(u)));
}
