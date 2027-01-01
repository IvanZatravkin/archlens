//! Side inheritance and traversal of authored anchors.

use archlens_report_model::doc::{Raw, RawMap};
use archlens_report_model::records::FlowSide;

pub(crate) fn side_of(value: Option<&Raw>) -> Option<FlowSide> {
    match value.and_then(Raw::as_str) {
        Some("base") => Some(FlowSide::Base),
        Some("head") => Some(FlowSide::Head),
        _ => None,
    }
}

fn list<'a>(map: &'a RawMap, key: &str) -> &'a [Raw] {
    map.get(key)
        .and_then(Raw::as_list)
        .map_or(&[], |list| &list.items)
}

pub(crate) fn maps<'a>(map: &'a RawMap, key: &str) -> impl Iterator<Item = &'a RawMap> {
    list(map, key).iter().filter_map(Raw::as_map)
}

pub(crate) enum Visit<'a> {
    Anchor(&'a RawMap, Option<FlowSide>),
    TypeKind(Option<&'a Raw>),
    ArrowKind(Option<&'a Raw>, Option<FlowSide>),
}

pub(crate) struct Anchors<'f, 'a> {
    single: bool,
    on: &'f mut dyn FnMut(Visit<'a>),
}

impl<'a> Anchors<'_, 'a> {
    fn visit(&mut self, value: Option<&'a Raw>, fallback: Option<FlowSide>) {
        let Some(anchor) = value.and_then(Raw::as_map) else {
            return;
        };
        let side = match anchor.get("at") {
            None | Some(Raw::Null) => fallback.or(self.single.then_some(FlowSide::Head)),
            at => side_of(at),
        };
        (self.on)(Visit::Anchor(anchor, side));
    }

    fn all(&mut self, owner: &'a RawMap, side: Option<FlowSide>) {
        for anchor in list(owner, "anchors") {
            self.visit(Some(anchor), side);
        }
    }

    /// The `anchor` and `anchors` of one element.
    pub(crate) fn element(&mut self, owner: &'a RawMap, side: Option<FlowSide>) {
        self.visit(owner.get("anchor"), side);
        self.all(owner, side);
    }
}

pub(crate) fn visit_root<'f, 'a>(
    root: &'a RawMap,
    on: &'f mut dyn FnMut(Visit<'a>),
) -> Anchors<'f, 'a> {
    let mut anchors = Anchors {
        single: root.contains_key("revision"),
        on,
    };
    if let Some(types) = root.get("types").and_then(Raw::as_map) {
        for spec in types.iter().filter_map(|(_, spec)| spec.as_map()) {
            (anchors.on)(Visit::TypeKind(spec.get("kind")));
            anchors.element(spec, None);
        }
    }
    for lane in maps(root, "lanes") {
        anchors.visit(lane.get("anchor"), None);
    }
    for picture in maps(root, "pictures") {
        let side = side_of(picture.get("side")).or(anchors.single.then_some(FlowSide::Head));
        for element in maps(picture, "boxes") {
            anchors.all(element, side);
            for port in maps(element, "inputs").chain(maps(element, "outputs")) {
                anchors.element(port, side);
            }
        }
        for arrow in maps(picture, "arrows") {
            (anchors.on)(Visit::ArrowKind(arrow.get("kind"), side));
            anchors.all(arrow, side);
        }
    }
    anchors
}
