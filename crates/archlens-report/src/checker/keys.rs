//! Which keys an authored mapping may have, the captions among them, and how the checker reads
//! authored values of any shape.

use std::sync::LazyLock;

use archlens_core::js;
use regex::Regex;

use super::Checker;
use archlens_report_model::doc::{Raw, RawMap, ReportFileError};
use archlens_report_model::js_raw::{js_string, same_value_zero};
use archlens_report_model::records::FlowSide;
use archlens_report_model::text_scan::pattern;

#[derive(Clone, Copy)]
pub(crate) enum Kind {
    Report(fn(&str) -> bool),
    Lane,
    Picture,
    Box,
    Arrow,
    Type,
    Port,
    Term,
    Section {
        captions: &'static [&'static str],
        fields: &'static [&'static str],
        forbidden: Option<fn(&str) -> Option<String>>,
    },
}

impl Kind {
    /// Free text is allowed only in these.
    fn captions(self) -> &'static [&'static str] {
        match self {
            Kind::Report(_) => &["title", "lead", "note"],
            Kind::Lane | Kind::Type => &["label", "caption"],
            Kind::Picture => &["title", "empty", "laneEmpty"],
            Kind::Box => &["title", "sub", "panel"],
            Kind::Arrow => &["label", "panel", "convert"],
            Kind::Port => &["caption"],
            Kind::Term => &["term", "text"],
            Kind::Section { captions, .. } => captions,
        }
    }

    /// Anchor and structure fields.
    fn fields(self) -> &'static [&'static str] {
        match self {
            Kind::Report(_) => &[
                "format",
                "baseRevision",
                "headRevision",
                "revision",
                "fingerprint",
                "types",
                "lanes",
                "pictures",
                "terms",
                "also",
            ],
            Kind::Lane => &["id", "context", "anchor"],
            Kind::Picture => &[
                "id", "side", "level", "overview", "bundle", "boxes", "arrows",
            ],
            Kind::Box => &[
                "id", "lane", "row", "anchors", "marker", "moved", "inputs", "outputs", "zoom",
            ],
            Kind::Arrow => &[
                "id", "from", "to", "fromPort", "toPort", "group", "kind", "channel", "message",
                "anchors", "marker", "moved", "backward",
            ],
            Kind::Type => &["kind", "definition", "anchor", "anchors"],
            Kind::Port => &[
                "id",
                "name",
                "type",
                "typeRef",
                "mode",
                "slot",
                "version",
                "sourceTag",
                "toTag",
                "message",
                "anchor",
                "anchors",
            ],
            Kind::Term => &[],
            Kind::Section { fields, .. } => fields,
        }
    }
}

/// `value.key` of an authored value; only a mapping has authored properties.
pub(crate) fn prop<'a>(value: &'a Raw, key: &str) -> Option<&'a Raw> {
    value.as_map()?.get(key)
}

/// `map.get(key)` of a map keyed by authored values: the last entry set wins.
pub(crate) fn lookup<'e, T>(entries: &'e [(Option<&Raw>, T)], key: Option<&Raw>) -> Option<&'e T> {
    entries
        .iter()
        .rev()
        .find(|(id, _)| same_value_zero(*id, key))
        .map(|(_, value)| value)
}

/// What `for (const item of value ?? [])` and `[...(value ?? [])]` visit; `None` when the value is
/// not iterable.
pub(super) fn iterate(value: Option<&Raw>) -> Option<Vec<Raw>> {
    match value {
        None | Some(Raw::Null) => Some(Vec::new()),
        Some(Raw::List(list)) => Some(list.items.clone()),
        Some(Raw::Str(text)) => Some(text.chars().map(|c| Raw::Str(c.to_string())).collect()),
        Some(_) => None,
    }
}

/// The items of `for (const item of value ?? [])`, or the error Node gives for it.
pub(super) fn iterable(value: Option<&Raw>) -> Result<Vec<Raw>, ReportFileError> {
    iterate(value).ok_or_else(|| {
        let found = match value {
            Some(Raw::Num(_)) => format!("number {}", js_string(value)),
            Some(Raw::Bool(_)) => format!("boolean {}", js_string(value)),
            _ => "object".to_string(),
        };
        ReportFileError(format!(
            "{found} is not iterable (cannot read property Symbol(Symbol.iterator))"
        ))
    })
}

/// `Object.keys(value ?? {})`.
fn object_keys(value: Option<&Raw>) -> Vec<String> {
    let indices = |count: usize| (0..count).map(|i| i.to_string()).collect();
    match value {
        Some(Raw::Map(map)) => map.iter().map(|(key, _)| key.to_string()).collect(),
        Some(Raw::List(list)) => indices(list.items.len()),
        Some(Raw::Str(text)) => indices(js::utf16_len(text)),
        _ => Vec::new(),
    }
}

static CAPTION_REF: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"([A-Za-z0-9_./-]+\.[a-z]{1,5}):([0-9]+)(?:-([0-9]+))?"));

impl Checker<'_> {
    pub(crate) fn keys(&mut self, kind: Kind, value: Option<&Raw>, what: &str) {
        self.unknown_keys(kind, object_keys(value), what);
    }

    pub(crate) fn keys_map(&mut self, kind: Kind, map: &RawMap, what: &str) {
        let keys = map.iter().map(|(key, _)| key.to_string()).collect();
        self.unknown_keys(kind, keys, what);
    }

    fn unknown_keys(&mut self, kind: Kind, keys: Vec<String>, what: &str) {
        for key in keys {
            let name = key.as_str();
            if kind.captions().contains(&name)
                || kind.fields().contains(&name)
                || matches!(kind, Kind::Report(section_key) if section_key(name))
            {
                continue;
            }
            let message = if let Kind::Section {
                forbidden: Some(reason),
                ..
            } = kind
                && let Some(message) = reason(name)
            {
                message
            } else {
                format!(
                    "key \"{key}\" is neither an anchor/structure field nor a caption; free text is allowed only in {}",
                    kind.captions().join(", ")
                )
            };
            self.failed(what, message);
        }
    }

    /// Checks the file references in an authored value's captions. `side` is the authored side,
    /// which need not name one.
    pub(crate) fn captions_of(
        &mut self,
        kind: Kind,
        value: Option<&Raw>,
        side: Option<&str>,
        what: &str,
    ) {
        if let Some(map) = value.and_then(Raw::as_map) {
            self.captions_of_map(kind, map, side, what);
        }
    }

    pub(crate) fn captions_of_map(
        &mut self,
        kind: Kind,
        map: &RawMap,
        side: Option<&str>,
        what: &str,
    ) {
        for key in kind.captions() {
            match map.get(key) {
                None => {}
                Some(Raw::Map(texts)) => {
                    for (_, text) in texts.iter() {
                        self.check_caption_refs(Some(text), side, what);
                    }
                }
                Some(Raw::List(texts)) => {
                    for text in &texts.items {
                        self.check_caption_refs(Some(text), side, what);
                    }
                }
                text => self.check_caption_refs(text, side, what),
            }
        }
    }

    /// A `file:line` quoted in free text must exist.
    pub(super) fn check_caption_refs(
        &mut self,
        text: Option<&Raw>,
        side: Option<&str>,
        what: &str,
    ) {
        let text = js_string(text);
        for found in CAPTION_REF.captures_iter(&text) {
            let file = &found[1];
            let side = match side {
                Some("base") => FlowSide::Base,
                Some("head") => FlowSide::Head,
                // `sources[side]` of a side that is neither is undefined.
                _ => {
                    self.throw(ReportFileError(format!(
                        "Cannot read properties of undefined (reading '{file}')"
                    )));
                    return;
                }
            };
            let other = match side {
                FlowSide::Head => FlowSide::Base,
                FlowSide::Base => FlowSide::Head,
            };
            let source = self
                .facts
                .lines(side, file)
                .or_else(|| self.facts.lines(other, file));
            let last = found.get(3).unwrap_or_else(|| found.get(2).expect("line"));
            match source {
                None => self.failed(
                    what,
                    format!("caption names {file}, which exists at neither revision"),
                ),
                Some(source)
                    if last.as_str().parse().unwrap_or(f64::INFINITY) > source.len() as f64 =>
                {
                    let message = format!("caption quotes {}, past the end of the file", &found[0]);
                    self.failed(what, message);
                }
                Some(_) => {}
            }
        }
    }
}
