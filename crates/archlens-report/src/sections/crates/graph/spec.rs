use archlens_core::{ReviewViewsData, RustAnchor, RustEdge, RustUseEdge, rust_edge_key};
use archlens_report_model::doc::{Raw, RawMap};
use archlens_report_model::js_raw::js_string;
use archlens_report_model::records::FlowSide;
use archlens_report_model::sections::CrateMarker;
use indexmap::{IndexMap, IndexSet};

pub(super) fn want(marker: &str) -> [bool; 2] {
    match marker {
        "added" => [false, true],
        "removed" => [true, false],
        _ => [true, true],
    }
}

fn map_of(value: &Raw) -> Option<&RawMap> {
    value.as_map()
}

pub(super) fn text_of<'a>(map: &'a RawMap, key: &str) -> Option<&'a str> {
    map.get(key).and_then(Raw::as_str)
}

pub(super) fn items<'a>(map: &'a RawMap, key: &str) -> &'a [Raw] {
    map.get(key)
        .and_then(Raw::as_list)
        .map_or(&[], |l| &l.items)
}

pub(super) fn maps<'a>(map: &'a RawMap, key: &str) -> impl Iterator<Item = &'a RawMap> {
    items(map, key).iter().filter_map(map_of)
}

/// `value ?? fallback` on an authored value: null counts as absent.
pub(super) fn non_null<'a>(map: &'a RawMap, key: &str) -> Option<&'a Raw> {
    map.get(key).filter(|v| **v != Raw::Null)
}

pub(super) fn truthy<'a>(map: &'a RawMap, key: &str) -> Option<&'a Raw> {
    map.get(key).filter(|v| v.truthy())
}

pub(super) fn truthy_text(map: &RawMap, key: &str) -> Option<String> {
    truthy(map, key).map(|v| js_string(Some(v)))
}

pub(super) fn text_or(map: &RawMap, key: &str, fallback: &str) -> String {
    non_null(map, key).map_or_else(|| fallback.to_string(), |v| js_string(Some(v)))
}

/// A wire's label, `caption ?? fallback`: a `false` or `0` caption is kept and labels nothing.
pub(super) fn wire_label(map: &RawMap, fallback: &str) -> String {
    match non_null(map, "caption") {
        None => fallback.to_string(),
        Some(caption) if caption.truthy() => js_string(Some(caption)),
        Some(_) => String::new(),
    }
}

/// `marker ?? 'unchanged'`, when it is one of the allowed strings.
pub(super) fn marker_of_spec(map: &RawMap) -> Option<CrateMarker> {
    match non_null(map, "marker") {
        None => Some(CrateMarker::Unchanged),
        Some(value) => value.as_str().and_then(CrateMarker::from_name),
    }
}

#[derive(Clone)]
pub(super) struct Group<'a> {
    pub(super) id: &'a str,
    pub(super) label: &'a str,
    pub(super) members: Vec<&'a str>,
}

pub(super) type Groups<'a> = IndexMap<&'a str, Group<'a>>;

pub(super) fn group_of(map: &RawMap) -> Group<'_> {
    Group {
        id: text_of(map, "id").unwrap_or_default(),
        label: text_of(map, "label").unwrap_or_default(),
        members: items(map, "members")
            .iter()
            .filter_map(Raw::as_str)
            .collect(),
    }
}

/// The crates a drawn endpoint stands for.
pub(super) fn ids<'a>(groups: &Groups<'a>, id: &'a str) -> Vec<&'a str> {
    groups
        .get(id)
        .map_or_else(|| vec![id], |g| g.members.clone())
}

/// The parsed edge keys a drawn edge stands for.
pub(super) fn keys_of(groups: &Groups<'_>, edge: &RawMap) -> Vec<String> {
    let from = text_of(edge, "from").unwrap_or_default();
    let to = text_of(edge, "to").unwrap_or_default();
    let kind = text_of(edge, "kind").unwrap_or("normal");
    let platform = text_of(edge, "platform");
    let mut keys = Vec::new();
    for from in ids(groups, from) {
        for to in ids(groups, to) {
            keys.push(rust_edge_key(&RustEdge {
                from: from.to_string(),
                to: to.to_string(),
                kind: "crate-dependency".into(),
                dependency_kind: kind.to_string(),
                platform: platform.map(str::to_string),
                optional: None,
                anchor: RustAnchor {
                    file: String::new(),
                    line: 0,
                },
            }));
        }
    }
    keys
}

pub(super) fn matching_uses<'a>(
    u: &RawMap,
    drawn_modules: &IndexSet<&str>,
    side_uses: &'a [RustUseEdge],
) -> Vec<&'a RustUseEdge> {
    let from = text_of(u, "from").unwrap_or_default();
    let to = text_of(u, "to").unwrap_or_default();
    let match_end = |spec_end: &str, module: &str, krate: &str| {
        if drawn_modules.contains(spec_end) {
            module == spec_end
        } else {
            krate == spec_end
        }
    };
    let line = u.get("line").and_then(Raw::as_num);
    side_uses
        .iter()
        .filter(|x| {
            match_end(from, &x.from, &x.from_crate)
                && match_end(to, &x.to, &x.to_crate)
                && u.get("path")
                    .is_none_or(|p| p.as_str() == Some(x.path.as_str()))
                && u.get("file")
                    .is_none_or(|f| f.as_str() == Some(x.anchor.file.as_str()))
                && (u.get("line").is_none() || line == Some(f64::from(x.anchor.line)))
        })
        .collect()
}

pub(super) fn positive_integer(value: Option<&Raw>) -> Option<f64> {
    value
        .and_then(Raw::as_num)
        .filter(|n| n.is_finite() && n.fract() == 0.0 && *n >= 1.0)
}

/// `text.split(/\r?\n/)[line - 1]`.
pub(super) fn captured_line(text: &str, line: f64) -> Option<&str> {
    let mut pieces = text.split('\n').peekable();
    let mut number = 1.0;
    while let Some(piece) = pieces.next() {
        if number == line {
            return Some(match pieces.peek() {
                Some(_) => piece.strip_suffix('\r').unwrap_or(piece),
                None => piece,
            });
        }
        number += 1.0;
    }
    None
}

pub(super) fn source_of<'a>(
    data: &'a ReviewViewsData,
    side: FlowSide,
    file: &str,
) -> Option<&'a str> {
    let sources = match side {
        FlowSide::Base => &data.review.sources.base,
        FlowSide::Head => &data.review.sources.head,
    };
    sources.get(file).map(String::as_str)
}

pub(super) fn joined_markers() -> String {
    CrateMarker::ALL
        .iter()
        .map(|m| m.as_str())
        .collect::<Vec<_>>()
        .join("/")
}

pub(super) trait CrateCheck {
    fn bad<M: AsRef<str>>(&mut self, what: &str, message: M);
    fn unknown(&mut self, kind: &str, map: &RawMap, what: &str);
    fn caption(&mut self, text: Option<&Raw>, side: FlowSide, what: &str);
    fn list<'a>(&mut self, spec: &'a RawMap, key: &str) -> &'a [Raw];
    fn warn(&mut self, what: &str, message: &str);
}
